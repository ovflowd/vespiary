import { createWriteStream } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { finished } from 'node:stream/promises';

import { cliMissing, missingCliMessage } from '#core/cli-missing.mjs';
import { MINUTE_MS } from '#core/constants.mjs';
import {
  readJson,
  readTextFile,
  writeFileAtomic,
  writeJsonAtomic,
} from '#core/fs.mjs';
import { createPaths } from '#core/paths.mjs';
import { scrubText } from '#core/scrub.mjs';
import { getProvider, listProviders } from '#providers/registry.mjs';
import {
  newestWindows,
  readWrittenWindows,
} from '#providers/usage-windows.mjs';
import { RESULT_TEXT_MAX } from '#services/constants.mjs';
import { boundResultText } from '#src/review/contract.mjs';

import { checkOutput } from './check-output.mjs';
import { LAUNCH_FILE, SETUP_MARKER, STOP_FILE } from './constants.mjs';
import { runGitHooks } from './git-hooks.mjs';
import { gitConfigEnv, workspaceConfig } from './git.mjs';
import { jobEnvironment } from './job-environment.mjs';
import { clearScratch, shareAccount } from './job-files.mjs';
import { processStartTime } from './proc.mjs';
import { wrapperFailure } from './resource-events.mjs';
import { stageReviewAccount } from './review-account.mjs';
import { exportReview } from './review-export.mjs';
import { attemptScratch, clearReviews } from './review-scratch.mjs';
import { finishGate } from './run-gate.mjs';
import { sandboxedCommand } from './sandbox-probe.mjs';
import { launchSpecSchema } from './schemas.mjs';
import { setupInvocation } from './setup-invocation.mjs';
import { createSupervisor } from './supervisor.mjs';
import { collectJobOutput } from './wrapper-usage.mjs';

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
    env: {
      ...invocation.env,
      ...gitConfigEnv(workspaceConfig(run.spec.workspaceRoot)),
    },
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
  const timeout = setTimeout(
    () => supervisor.stop('timeout'),
    run.spec.timeoutMs
  );
  const { review, command, args } = run.spec;
  const roots = [run.files.scratch];
  const agent = { command, args };
  const boxed = await sandboxedCommand(roots, agent, run.env, Boolean(review));
  const exit = await supervisor.run(
    boxed.command,
    boxed.args,
    {
      cwd: run.spec.cwd,
      env: run.env,
      stdio: [io.stdin ? io.stdin.fd : 'ignore', 'pipe', io.stderr.fd],
    },
    child => {
      pidWrite = writeAgentPid(run, child);
      child.stdout?.on('data', (/** @type {Buffer} */ chunk) => {
        if (!io.output.errored) {
          io.output.write(chunk);
        }

        io.collector.push(chunk);
      });
    }
  );
  clearTimeout(timeout);
  io.collector.flush();
  await pidWrite;

  return exit;
};

/** Runs checks with setup privileges and without a provider process.
 * @param {WrapperRun} run - Launch
 * @param {Supervisor} supervisor - Child controls
 * @param {AgentIo['output']} output - Job log */
async function runChecks(run, supervisor, output) {
  const { spec } = run;
  if (spec.queueIntegration) {
    return { code: 0, signal: null, spawnError: null };
  }
  /** @type {ChildExit} */
  let exit = { code: null, signal: null, spawnError: null };
  run.mergeReport = [];
  const timer = setTimeout(() => supervisor.stop('timeout'), spec.timeoutMs);
  try {
    for (const [command, ...args] of spec.checks ?? []) {
      const report = checkOutput();
      output.write(`${JSON.stringify([command, ...args])}\n`);
      exit = await supervisor.run(
        command,
        args,
        {
          cwd: spec.cwd,
          env: {
            ...Object.fromEntries(
              Object.entries(run.env).filter(([name]) =>
                spec.checksEnv?.includes(name)
              )
            ),
            ...gitConfigEnv(workspaceConfig(spec.workspaceRoot)),
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
        child => {
          for (const stream of [child.stdout, child.stderr]) {
            stream?.on('data', (/** @type {Buffer} */ chunk) => {
              if (stream === child.stdout) {
                report.output(chunk);
              } else {
                report.error(chunk);
              }
              output.write(chunk);
            });
          }
        }
      );
      if (exit.code === null || supervisor.reason !== 'exit') {
        break;
      }
      run.mergeReport.push(report.result(exit.code));
      exit = { ...exit, code: 0 };
    }
  } finally {
    clearTimeout(timer);
  }
  return exit;
}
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
  const output = createWriteStream(files.output, { flags: 'a', mode });
  stack.defer(async () => {
    output.end();
    await finished(output).catch(() => {});
  });
  // A full disk must not kill the wrapper: it would leave the agent running
  // with nobody to write its status.
  output.on('error', error => {
    collector.noteError(`could not write ${files.output}: ${error.message}`);
  });
  const supervisor = stack.use(
    createSupervisor({
      cancelGraceMs: spec.cancelGraceMs,
      stopFile: join(files.dir, STOP_FILE),
    })
  );
  let setupError = null;
  let saveLogin;
  try {
    if (spec.review) {
      await clearReviews(files.dir);
      await exportReview(run);
    }
    if (spec.setup) {
      setupError = await runSetup(run, supervisor);
    }
    if (!setupError && spec.review?.account) {
      saveLogin = await stageReviewAccount(run);
    }
  } catch (error) {
    setupError = String(error);
  }

  /** @type {ChildExit} */
  let exit = { code: null, signal: null, spawnError: null };
  if (setupError === null && supervisor.reason === 'exit') {
    if (spec.checks) {
      exit = await runChecks(run, supervisor, output);
    } else {
      const io = { stdin, stderr, output, collector };
      ({ exit, setupError } = await finishGate(run, supervisor, io, runAgent));
    }
  }

  await saveLogin?.().catch(() => {});
  if (exit.code === 0 && supervisor.reason === 'exit') {
    const hookFailure = await runGitHooks(spec, supervisor, stderr, run.env);
    if (hookFailure) {
      exit = { ...exit, code: 1 };
    }
  }
  return { exit, setupError, reason: supervisor.reason };
};

/**
 * The status the daemon reads: how the agent ended, why, and what it produced.
 *
 * @param {WrapperRun} run - The launch
 * @param {ChildrenEnd} ended - How the children ended
 * @param {CollectedOutput} output - What the agent's output held
 * @returns {Omit<JobStatus, 'resultText' | 'startedAt' | 'finishedAt'>} The
 * status, without result text and times
 */
const describeExit = (run, { exit, setupError, reason }, output) => {
  const setupFailed =
    setupError !== null &&
    (reason === 'exit' || setupError.startsWith('blocked: gate failing'));
  /** @type {JobStatus['reason']} */
  let finalReason = reason;
  let error = output.lastError;
  if (setupFailed) {
    finalReason = 'setup-error';
    error = setupError;
  } else if (cliMissing(exit, run.spec.command, run.env, run.spec.cwd)) {
    finalReason = 'spawn-error';
    error = missingCliMessage(run.adapter?.label ?? run.spec.command);
  } else if (exit.spawnError) {
    finalReason = 'spawn-error';
    error = `could not start ${run.spec.command}: ${exit.spawnError}`;
  }

  return {
    attempt: run.spec.attempt,
    exitCode: exit.code,
    signal: exit.signal,
    reason: finalReason,
    error: error ? scrubText(error, Infinity, run.env.VESPIARY_TOKEN) : null,
    isError: output.isError,
    sessionId: output.sessionId,
    usage: output.usage.map(entry => ({
      ...entry,
      model: entry.model ?? run.spec.model,
    })),
  };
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
  const files = createPaths(options.home).job(options.jobId);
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

  return { spec, files, mode, env, pidInfo, parseOutputLine, adapter };
};

/**
 * `vespiary exec-wrapper --job <id>`: runs one job's agent detached from the
 * daemon. Runs the project's setup command first when the launch asks for it,
 * streams the agent's stdout into `output.jsonl`, parses usage, session and
 * result from it with the provider's parser, and finally writes `status.json`
 * atomically. The daemon only ever reads these files, so it can restart at any
 * time.
 *
 * @param {{ jobId: string, home: string, env?: NodeJS.ProcessEnv }} options
 * - The job, Vespiary's home, the agent env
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
  const resultFile = await readResultFile(files.result);
  if (!resultFile.trim() && output.finalText) {
    await writeFileAtomic(files.result, `${output.finalText}\n`, { mode });
  }

  /** @type {JobStatus} */
  const status = {
    ...describeExit(run, ended, output),
    ...(run.spec.gate && {
      gatePassed:
        ended.exit.code === 0 &&
        ended.reason === 'exit' &&
        !ended.setupError &&
        !output.isError,
    }),
    ...(run.mergeReport && { mergeReport: run.mergeReport }),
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
    await writeJsonAtomic(files.status, status, { mode });
  }
  return ended.exit.code ?? 1;
};
