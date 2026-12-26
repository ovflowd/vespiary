import { createWriteStream } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { finished } from 'node:stream/promises';

import { writeFileAtomic, writeJsonAtomic } from '#core/atomic-write.mjs';
import { MINUTE_MS } from '#core/constants.mjs';
import { readJson, readTextFile } from '#core/fs.mjs';
import { KeyMask } from '#core/key-mask.mjs';
import { MaskedLog } from '#core/masked-log.mjs';
import { createPaths } from '#core/paths.mjs';
import { processStartTime } from '#core/proc.mjs';
import { runCommand } from '#core/process.mjs';
import { environmentKeys } from '#providers/job-keys.mjs';
import { getProvider, listProviders } from '#providers/registry.mjs';
import {
  newestWindows,
  readWrittenWindows,
} from '#providers/usage-windows.mjs';
import { RESULT_TEXT_MAX } from '#services/constants.mjs';
import { boundResultText } from '#src/review/contract.mjs';

import { agentStreams } from './agent-streams.mjs';
import { checkFolders, checkParent } from './check-environment.mjs';
import { LAUNCH_FILE, SETUP_MARKER, STOP_FILE } from './constants.mjs';
import { withoutDebugSignal } from './debug-signal.mjs';
import { configurationFailure } from './failure.mjs';
import { runGitHooks } from './git-hooks.mjs';
import { jobEnvironment } from './job-environment.mjs';
import { clearScratch, shareAccount, signStatus } from './job-files.mjs';
import { wrapperFailure } from './resource-events.mjs';
import { maskResultFile } from './result-file.mjs';
import { tendLogin } from './review-account.mjs';
import { exportReview, settleExport } from './review-export.mjs';
import { freshHome } from './review-home.mjs';
import { attemptScratch, clearReviews } from './review-scratch.mjs';
import { runChecks } from './run-checks.mjs';
import { finishGate } from './run-gate.mjs';
import { sandboxedCommand, socketFolders } from './sandbox-probe.mjs';
import { launchSpecSchema } from './schemas.mjs';
import { setupInvocation } from './setup-invocation.mjs';
import { createSupervisor } from './supervisor.mjs';
import { collectJobOutput, describeExit } from './wrapper-usage.mjs';

/** @import { ChildProcess } from 'node:child_process' */
/** @import { FileHandle } from 'node:fs/promises' */
/**
 * @import {
 *   AgentIo,
 *   ChildExit,
 *   ChildrenEnd,
 *   CollectedOutput,
 *   JobStatus,
 *   LaunchSpec,
 *   OutputCollector,
 *   PidInfo,
 *   Supervisor,
 *   WrapperRun,
 * } from './types.d.ts'
 */

/**
 * Contents of the agent's result file, or empty when there is none (or it is
 * not a regular file). The agent writes it, so it is opened without following
 * a symlink and read through that one handle, capped at what a result keeps.
 *
 * @param {string} path - The result file
 * @returns {Promise<string>} Its text
 */
export const readResultFile = async path => {
  try {
    // UTF-8 takes at most four bytes per character.
    const text = await readTextFile(path, { maxBytes: RESULT_TEXT_MAX * 4 });

    return text ?? '';
  } catch {
    return '';
  }
};

/**
 * The result an agent wrote to its result file, as Codex does with its last
 * message. A review is not told of this file, so whatever is in it is not its
 * report. With an agent user, the message is taken from the agent's output,
 * which only its wrapper reads.
 *
 * @param {WrapperRun} run - The launch
 * @param {CollectedOutput} output - What the agent's output held
 * @returns {string | Promise<string>} The text, empty when it wrote none
 */
const reportFile = ({ spec, files }, { lastText }) => {
  if (!spec.shared) {
    return spec.review ? '' : readResultFile(files.result);
  }

  return spec.args.includes(files.result) ? lastText : '';
};

/**
 * How a setup command ended, for the last line of its log.
 *
 * @param {ChildExit} result - How it exited
 * @param {string | null} timedOut - Why it was stopped, when it timed out
 * @param {number} ms - How long it ran
 * @returns {string} The line
 */
const setupEnding = (result, timedOut, ms) => {
  const after = `after ${(ms / 1000).toFixed(1)} s`;
  if (result.spawnError) {
    return `could not run the setup command: ${result.spawnError}`;
  }

  if (timedOut) {
    return timedOut;
  }

  return result.code === null
    ? `setup stopped by ${result.signal} ${after}`
    : `setup exited with code ${result.code} ${after}`;
};

/**
 * The project's setup command, run in the worktree with only the variables the
 * launch allows. Its output goes to its own log, `setup.log`, so the agent's
 * stderr holds only the agent's. Its marker is written once it succeeded, so a
 * later attempt in the same worktree skips it.
 *
 * @param {WrapperRun} run - The launch
 * @param {Supervisor} supervisor - Runs the command and stops it
 * @returns {Promise<string | null>} Why it failed, or null
 */
const runSetup = async (run, supervisor) => {
  const setup = /** @type {NonNullable<LaunchSpec['setup']>} */ (
    run.spec.setup
  );
  await using log = await open(run.files.setup, 'a', run.mode);
  await log.write(`[vespiary] setup: ${setup.command}\n`);
  /** @type {string | null} */
  let timedOut = null;
  const invocation = await setupInvocation(run, setup);
  if (setup.reviewInstall && invocation.env.NODE_OPTIONS) {
    await log.write(
      '[vespiary] No OS sandbox available. Dependency symlinks require Landlock or bubblewrap.\n'
    );
  }
  const timer = setTimeout(() => {
    timedOut = `setup command timed out after ${Math.round(setup.timeoutMs / MINUTE_MS)} min`;
    supervisor.kill();
  }, setup.timeoutMs);
  const startedAt = Date.now();
  const result = await supervisor.run(invocation.command, invocation.args, {
    cwd: run.spec.cwd,
    env: invocation.env,
    stdio: ['ignore', log.fd, log.fd],
  });
  clearTimeout(timer);
  await log.write(
    `[vespiary] ${setupEnding(result, timedOut, Date.now() - startedAt)}\n`
  );

  if (result.spawnError) {
    return `could not run the setup command: ${result.spawnError}`;
  }

  const failure =
    timedOut ??
    (result.code === 0
      ? null
      : `setup command failed (${result.code ?? result.signal})`);
  if (failure === null && supervisor.reason === 'exit') {
    await writeFileAtomic(join(run.files.dir, SETUP_MARKER), setup.command, {
      mode: run.mode,
    });
  }

  return failure;
};

/**
 * Records the agent group leader so the daemon can also reap a verified
 * group after wrapper failure.
 *
 * @param {WrapperRun} run - The launch
 * @param {ChildProcess} child - The agent group leader
 * @returns {Promise<void>}
 */
const writeAgentPid = async (run, child) => {
  const agentPid = child.pid ?? null;
  let agentStartTime = null;
  if (agentPid) {
    agentStartTime = await processStartTime(agentPid);
  }

  await writeJsonAtomic(
    run.files.pidfile,
    { ...run.pidInfo, agentPid, agentStartTime },
    { mode: run.mode }
  );
};

/**
 * Runs the agent until it exits or the timeout stops it, streaming its stdout
 * into the output file and the collector.
 *
 * @param {WrapperRun} run - The launch
 * @param {Supervisor} supervisor - Runs the agent and stops it
 * @param {AgentIo} io - The agent's streams and the collector its stdout goes
 * to
 * @returns {Promise<ChildExit>} How the agent ended
 */
const runAgent = async (run, supervisor, io) => {
  /** @type {Promise<void> | undefined} */
  let pidWrite;
  // A run that fails before its agent starts must not wait for this.
  const timeout = setTimeout(
    () => supervisor.stop('timeout'),
    run.spec.timeoutMs
  ).unref();
  const { review, command, args } = run.spec;
  /**
   * @param {{ command: string, args: string[] }} invocation - Program for the agent's place
   * @returns {Promise<{ command: string; args: string[]; }>}
   * The command and arguments suitable for the selected sandbox.
   */
  const box = invocation =>
    sandboxedCommand([run.files.scratch], invocation, run.env, {
      enabled: Boolean(review),
      hidden: run.hidden,
    });
  const agent = await withoutDebugSignal(
    { command, args },
    run.env,
    async probe => {
      const boxed = await box(probe);
      const place = { cwd: run.spec.cwd, env: run.env };

      return runCommand(boxed.command, boxed.args, place);
    }
  );
  const boxed = await box(agent);
  const streams = await agentStreams(run, io);
  const exit = await supervisor.run(
    boxed.command,
    boxed.args,
    {
      cwd: run.spec.cwd,
      env: run.env,
      stdio: [io.stdin ? io.stdin.fd : 'ignore', 'pipe', streams.stderr],
    },
    child => {
      pidWrite = writeAgentPid(run, child);
      // Awaited once the agent has ended. An agent without its record is stopped
      // at once, because the daemon could not do it.
      void pidWrite.catch(() => supervisor.kill());
      streams.attach(child);
    }
  );
  clearTimeout(timeout);
  await streams.finish();
  await maskResultFile(run);
  await pidWrite;
  if (supervisor.reason === 'exit' && !exit.spawnError) {
    exit.configurationError = await configurationFailure(run, io.collector);
  }

  return exit;
};

/**
 * Runs the agent and the checks after it. A failure of the wrapper itself, on a
 * full disk for example, becomes the job's error: without a status the daemon
 * would only know that the wrapper is gone.
 *
 * @param {WrapperRun} run - The launch
 * @param {Supervisor} supervisor - Runs them and stops them
 * @param {AgentIo} io - The agent's streams and the collector of its stdout
 * @returns {Promise<Omit<ChildrenEnd, 'reason'>>} How the
 * agent ended, and why the run failed otherwise
 */
const runGated = async (run, supervisor, io) => {
  try {
    const ended = await finishGate(run, supervisor, io, runAgent);

    return ended;
  } catch (error) {
    return {
      exit: { code: null, signal: null, spawnError: null },
      setupError: `could not run the agent: ${/** @type {Error} */ (error).message}`,
    };
  }
};

/** @param {ChildExit} exit - Provider result
 * @param {Supervisor} supervisor - Child lifecycle
 * @returns {boolean}
 * True only after a clean normal exit without a configuration error.
 */
const canRunHooks = (exit, supervisor) =>
  exit.code === 0 && !exit.configurationError && supervisor.reason === 'exit';

/**
 * Opens the job's log.
 *
 * @param {WrapperRun} run - The launch
 * @param {OutputCollector} collector - Notes that the log cannot be written
 * @param {AsyncDisposableStack} stack - Closes the log
 * @returns {MaskedLog} The log, which hides the job's keys
 */
const openLog = ({ files, mask, mode }, collector, stack) => {
  const file = createWriteStream(files.output, { flags: 'a', mode });
  const log = new MaskedLog(mask, bytes => {
    if (!file.errored) {
      file.write(bytes);
    }
  });
  stack.defer(async () => {
    log.flush();
    file.end();
    await finished(file).catch(() => {});
  });
  // A full disk must not kill the wrapper: it would leave the agent running
  // with nobody to write its status.
  file.on('error', error => {
    collector.noteError(`could not write ${files.output}: ${error.message}`);
  });
  return log;
};

/**
 * Reviews have their own sandbox and temporary home.
 * @param {LaunchSpec} spec - The launch
 * @returns {number | boolean | { commands: string[][]; root: string; resumeArgs: string[]; env: string[]; } | null}
 * A truthy result when check or setup execution needs dedicated directories.
 */
const needsCheckFolders = spec =>
  spec.gate ||
  spec.checks?.length ||
  (spec.setup && !spec.review && !spec.setup.reviewInstall);

/**
 * @param {WrapperRun} run - The launch, which gets the folders
 * @param {AsyncDisposableStack} stack - Removes them with the run
 */
const addCheckFolders = async (run, stack) => {
  if (needsCheckFolders(run.spec)) {
    const parent = await checkParent(run.files.dir);
    run.checkDirs = await checkFolders(parent, stack);
  }
};

/**
 * Runs setup (when the launch asks for it) and then the agent, with the job's
 * output files open.
 *
 * @param {WrapperRun} run - The launch
 * @param {OutputCollector} collector - Reads the agent's stdout
 * @returns {Promise<ChildrenEnd>} How the children ended
 */
const runChildren = async (run, collector) => {
  const { files, spec, mode } = run;
  await using stack = new AsyncDisposableStack();
  /** @type {FileHandle | null} */
  let stdin = null;
  if (spec.stdin === 'prompt') {
    stdin = await open(files.prompt, 'r');
    stack.use(stdin);
  }

  const stderr = await open(files.stderr, 'a', mode);
  stack.use(stderr);
  const output = openLog(run, collector, stack);
  const supervisor = stack.use(
    createSupervisor({
      cancelGraceMs: spec.cancelGraceMs,
      stopFile: join(files.dir, STOP_FILE),
    })
  );
  let setupError = null;
  let gateFailureSummary;
  let saveLogin;
  try {
    if (spec.review) {
      await clearReviews(files.dir);
      await exportReview(run);
    }
    await addCheckFolders(run, stack);
    if (spec.setup) {
      setupError = await runSetup(run, supervisor);
    }
    if (!setupError) {
      await settleExport(run);
      await freshHome(run);
      saveLogin = await tendLogin(run);
    }
  } catch (error) {
    setupError = String(error);
  }

  /** @type {ChildExit} */
  let exit = { code: null, signal: null, spawnError: null };
  if (setupError === null && supervisor.reason === 'exit') {
    if (spec.checks) {
      exit = await runChecks(run, supervisor, { output, collector });
    } else {
      const io = { stdin, stderr, output, collector, leftovers: stack };
      ({ exit, setupError, gateFailureSummary } = await runGated(
        run,
        supervisor,
        io
      ));
    }
  }

  await saveLogin?.().catch(() => {});
  if (canRunHooks(exit, supervisor)) {
    const hookFailure = await runGitHooks(spec, supervisor, stderr, run.env);
    if (hookFailure) {
      exit = { ...exit, code: 1 };
    }
  }
  return { exit, setupError, gateFailureSummary, reason: supervisor.reason };
};

/**
 * Reads and checks the launch the daemon wrote, and records the wrapper's own
 * pid.
 *
 * @param {{ jobId: string, home: string, env?: NodeJS.ProcessEnv }} options
 * - The job, Vespiary's home, the env
 * @returns {Promise<WrapperRun>} The launch
 */
const startRun = async options => {
  const paths = createPaths(options.home);
  const files = paths.job(options.jobId);
  const raw = await readJson(join(files.dir, LAUNCH_FILE), null);
  const spec = launchSpecSchema.parse(raw);
  if (spec.review) {
    files.scratch = attemptScratch(files.scratch, spec.attempt);
  }
  if (spec.shared) {
    process.umask(0o007);
  }

  const mode = spec.shared ? 0o660 : 0o600;
  const { parseOutputLine } = getProvider(spec.parser);
  const adapter =
    listProviders().find(candidate => candidate.id === spec.provider) ?? null;
  const startTime = await processStartTime(process.pid);
  /** @type {PidInfo} */
  const pidInfo = { pid: process.pid, startTime, attempt: spec.attempt };
  await writeJsonAtomic(files.pidfile, pidInfo, { mode });
  const env = jobEnvironment(options.env ?? process.env);
  const hidden = await socketFolders(paths.run, env);

  return {
    spec,
    files,
    mode,
    env,
    mask: new KeyMask(environmentKeys(env)),
    pidInfo,
    parseOutputLine,
    adapter,
    hidden,
  };
};

/**
 * `vespiary exec-wrapper --job <id>`: runs one job's agent detached from the
 * daemon. Runs the project's setup command first when the launch asks for it,
 * streams the agent's stdout into `output.jsonl`, parses usage, session and
 * result from it with the provider's parser, and finally writes `status.json`
 * atomically. The daemon only ever reads these files, so it can restart at any
 * time.
 *
 * @param {{ jobId: string, home: string, env?: NodeJS.ProcessEnv,
 * statusKey?: string }} options - The job, Vespiary's home, the agent env, and
 * the key of the status. Only this process and the daemon have it: it goes into
 * no file and no environment of the job
 * @returns {Promise<number>} The agent's exit code (1 when it could not run)
 */
export const runExecWrapper = async options => {
  const startedAt = Date.now();
  const run = await startRun(options);
  const { files, mode } = run;
  const { ended, output } = await collectJobOutput(run, runChildren);
  const resource = await wrapperFailure(run.spec);
  // Run as the agent user, whatever the agent left in scratch may be closed to
  // the daemon that removes it later.
  if (run.spec.shared && !run.spec.review) {
    await clearScratch(files.scratch, run.spec.pendingMerge);
    await shareAccount(files.dir);
  }

  // Read as the agent's user: the daemon may not be able to open the home the
  // CLI wrote its files to.
  const written = await readWrittenWindows(run.adapter, run.env);
  const windows = newestWindows(output.windows, written);
  const resultFile = await reportFile(run, output);
  if (!resultFile.trim() && output.finalText) {
    await writeFileAtomic(files.result, `${output.finalText}\n`, { mode });
  }

  const outcome = describeExit(run, ended, output);
  if (run.spec.gate) {
    outcome.gatePassed =
      ended.exit.code === 0 &&
      ended.reason === 'exit' &&
      !ended.setupError &&
      !ended.exit.configurationError &&
      !output.isError;
  }
  if (run.mergeReport) {
    outcome.mergeReport = run.mergeReport;
    outcome.checkProblems = run.checkProblems;
  }

  /** @type {JobStatus} */
  const status = {
    ...outcome,
    ...resource,
    resultText: boundResultText(resultFile.trim() || output.finalText),
    ...(windows.length > 0 && { windows }),
    startedAt,
    finishedAt: Date.now(),
  };
  try {
    if (run.spec.review) {
      await clearReviews(files.dir, run.spec.attempt);
    }
  } finally {
    const safe = run.mask.maskRecord(status);
    const signed = signStatus(safe, options.statusKey);
    await writeJsonAtomic(files.status, signed, { mode });
  }
  return ended.exit.code ?? 1;
};
