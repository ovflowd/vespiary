import { open, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';

import { writeFileAtomic } from '#core/atomic-write.mjs';
import { readTail } from '#core/file-tail.mjs';
import {
  maskDiagnosticBlocks,
  maskPrivateKeys,
  scrubText,
} from '#core/scrub.mjs';
import { cutStart, cutText } from '#core/text.mjs';
import {
  GATE_FAILURE_PREFIX,
  summarizeGateFailure,
} from '#web/lib/gate-failure.mjs';

import { checkEnvironment } from './check-environment.mjs';
import { resumeArgs } from './completion-gate.mjs';
import { runGitHooks } from './git-hooks.mjs';

/** @import {WrapperRun,Supervisor,AgentIo,ChildExit} from './types.d.ts' */

/** How much of the end of an output is kept and read. */
const TAIL_LIMIT = 48 * 1024;
/** The kept output can start inside a secret, and half of one is not recognized. */
const CUT_MARGIN = 16 * 1024;
const ERROR_MAX = 1800;
const FEEDBACK_MAX = 6000;
const COMMAND_MAX = 250;
const NAME_MAX = 500;
/** A first line, which lost its start if the output did. That may have been the
 * only sign that the rest of it is a secret. */
const FIRST_LINE = /^.*\s*/;

/** How Node.js, Playwright, Jest, Vitest, TAP, pytest and Go name a failed
 * test. Not the output that Jest shows, the sum of ESLint, and tests that TAP
 * expects to fail. */
const FAILED_TEST =
  /^[ \t]*(?!● Console$|✖ \d+ problems? \(|not ok .*# (?:TODO|SKIP)\b)(?:test at|[✖✗✘×●]|not ok|(?:--- )?FAIL(?:ED)?:?) +\S.*/gmu;

/** Says which tests of a check or push hook failed and how its output ended.
 * Everything is masked before test names or lines are selected, while header
 * and key boundaries are still present, and before anything is cut.
 * @param {WrapperRun} run - Launch
 * @param {string[]} command - Failing command and arguments, or what a hook says
 * @param {string} outcome - Exit status, signal or launch error; none for a hook
 * @param {{tail:string,cut:boolean}} end - Bounded end of its output, and whether the start of the output is left out of it
 * @returns {{ error: string; feedback: string; summary: string; }}
 * A short error, longer repair feedback, and a masked failure summary.
 */
const describeFailed = (run, command, outcome, { tail, cut }) => {
  // Only the first line of a private key tells what it is. Terminal controls
  // can erase that line, or split it until they are stripped.
  /**
   * @param {string} text - From the command
   * @returns {string}
   * Text suitable for persisted and user-facing check diagnostics.
   */
  const clean = text =>
    scrubText(
      maskPrivateKeys(
        // Stripping can join a key that a control sequence had split.
        run.mask.mask(
          stripVTControlCharacters(maskDiagnosticBlocks(run.mask.mask(text)))
        )
      ),
      Infinity,
      run.env.VESPIARY_TOKEN
    );
  const said = clean(tail);
  const first = said.length - said.replace(FIRST_LINE, '').length;
  const plain = said
    .slice(cut ? Math.max(CUT_MARGIN, first) : 0)
    .replace(/^[\uDC00-\uDFFF]/, '')
    .trimEnd();
  // Node.js repeats all failed tests at the end.
  const listed =
    plain
      .split(/^✖ failing tests:$/m)
      .slice(1)
      .join('\n') || plain;
  const names = (listed.match(FAILED_TEST) ?? [])
    .map(name => name.trim().replace(/^(FAILED .*?) - .*/, '$1'))
    .filter(name => name.length <= NAME_MAX);
  const failed = [...new Set(names)].join('\n');
  const head = cutText(
    clean(
      outcome ? `${JSON.stringify(command)} (${outcome})` : command.join(' ')
    ),
    COMMAND_MAX
  );
  const summary = summarizeGateFailure(
    command.map(clean),
    clean(outcome),
    plain
  );

  /**
   * @param {number} max - Longest report
   * @returns {string} A report constrained to the caller's output limit.
   */
  const report = max => {
    const parts = [head];
    if (failed) {
      parts.push('Failed tests:', cutText(failed, max / 2));
    }
    if (plain) {
      parts.push('End of the output:');
      parts.push(cutStart(plain, max - parts.join('\n').length - 1));
    }
    return parts.join('\n');
  };
  return {
    error: report(ERROR_MAX),
    feedback: report(FEEDBACK_MAX),
    summary: scrubText(run.mask.mask(summary), 1200, run.env.VESPIARY_TOKEN),
  };
};

/** Run commands with the same environment boundary as setup.
 * @param {WrapperRun} run - Launch
 * @param {Supervisor} supervisor - Child controls
 * @param {AgentIo} io - Streams and collector
 * @returns {Promise<{ error: string; feedback: string; summary: string; } | null>}
 * The first failed check's evidence, or null when all checks pass.
 */
const checkGate = async (run, supervisor, io) => {
  const gate = run.spec.gate;
  if (!gate) {
    return null;
  }
  const env = checkEnvironment(run, gate.env, gate.root);
  const timer = setTimeout(
    () => supervisor.stop('timeout'),
    run.spec.timeoutMs
  );
  try {
    for (const [command, ...args] of gate.commands) {
      let tail = '';
      let cut = false;
      const label = JSON.stringify([command, ...args]);
      io.output.write(`[vespiary] gate ${label}\n`);
      const result = await supervisor.run(
        command,
        args,
        {
          cwd: run.spec.cwd,
          env,
          privateFiles: !run.spec.shared,
          stdio: ['ignore', 'pipe', 'pipe'],
        },
        child => {
          for (const stream of [child.stdout, child.stderr]) {
            stream?.on('data', (/** @type {Buffer} */ chunk) => {
              const all = tail + chunk.toString();
              cut ||= all.length > TAIL_LIMIT;
              tail = all.slice(-TAIL_LIMIT);
              io.output.write(chunk);
            });
          }
        }
      );
      if (result.code !== 0 || supervisor.reason !== 'exit') {
        return describeFailed(
          run,
          [command, ...args],
          String(
            result.spawnError ??
              result.code ??
              result.signal ??
              supervisor.reason
          ),
          { tail, cut }
        );
      }
    }
    return null;
  } finally {
    clearTimeout(timer);
  }
};

/** Run the push hooks, which print to the job's stderr.
 * @param {WrapperRun} run - Launch
 * @param {Supervisor} supervisor - Child controls
 * @param {AgentIo} io - Streams and collector
 * @returns {Promise<{ error: string; feedback: string; summary: string; } | null>} The hook failure, or null if the hooks passed.
 */
async function checkHooks(run, supervisor, io) {
  const failure = await runGitHooks(run.spec, supervisor, io.stderr, run.env);
  if (!failure) {
    return null;
  }
  const { text, size } = await readTail(run.files.stderr, 0, {
    maxBytes: TAIL_LIMIT,
  });
  // A hook that redirects to /dev/stderr empties the file, so its earlier size
  // does not tell where the output starts. The line with the command does, and
  // if it is gone, all that is left is output.
  const parts = text.split(/\[pre-push\] \[".*\n/);
  // After that line, the output of the hook is whole.
  const cut = parts.length === 1 && size > TAIL_LIMIT;
  return describeFailed(run, [failure], '', { tail: parts.at(-1) ?? '', cut });
}

/** The turn before the checks, which a recheck of a finished job does without.
 * @param {WrapperRun} run - Launch
 * @param {Supervisor} supervisor - Child controls
 * @param {AgentIo} io - Streams and collector
 * @param {(launch: WrapperRun, controls: Supervisor, streams: AgentIo) => Promise<ChildExit>} runAgent - Provider runner
 * @returns {Promise<ChildExit>} How the turn ended
 */
const firstTurn = async (run, supervisor, io, runAgent) => {
  if (run.spec.gate?.recheck) {
    return { code: 0, signal: null, spawnError: null };
  }
  const exit = await runAgent(run, supervisor, io);
  return exit;
};

/** Retry failed checks and push hooks through the original provider session.
 * @param {WrapperRun} run - Launch
 * @param {Supervisor} supervisor - Child controls
 * @param {AgentIo} io - Streams and collector
 * @param {(launch: WrapperRun, controls: Supervisor, streams: AgentIo) => Promise<ChildExit>} runAgent - Provider runner
 * @returns {Promise<{ exit: ChildExit; setupError: null; gateFailureSummary?: undefined; } | { exit: { code: number; configurationError?: string | null; signal: string | null; errorCode?: string; spawnError: string | null; }; setupError: string; gateFailureSummary: string; }>}
 * The final exit and any failure details left after the repair attempts.
 */
export async function finishGate(run, supervisor, io, runAgent) {
  // A launch with push hooks alone, or with nothing to check, may have none.
  const gate = run.spec.gate ?? { resumeArgs: [], recheck: undefined };
  const recheck = gate.recheck;
  let exit = await firstTurn(run, supervisor, io, runAgent);
  for (
    let attempt = 0;
    exit.code === 0 &&
    !exit.configurationError &&
    !io.collector.result().isError &&
    supervisor.reason === 'exit';
    attempt++
  ) {
    let failure = await checkGate(run, supervisor, io);
    if (!failure) {
      failure = await checkHooks(run, supervisor, io);
    }
    if (!failure) {
      return { exit, setupError: null };
    }
    // The stop ended the command, so its result says nothing about the work.
    const reason = /** @type {Supervisor['reason']} */ (supervisor.reason);
    if (reason === 'cancelled') {
      return { exit: { ...exit, code: 1 }, setupError: null };
    }
    const setupError = `${GATE_FAILURE_PREFIX}\n${failure.error}`;
    const args = resumeArgs(
      gate.resumeArgs,
      io.collector.result().sessionId ?? recheck ?? null
    );
    if (attempt === 2 || !args || supervisor.reason !== 'exit') {
      return {
        exit: { ...exit, code: 1 },
        setupError,
        gateFailureSummary: failure.summary,
      };
    }
    const prompt = join(run.files.scratch, 'gate-feedback');
    await writeFileAtomic(
      prompt,
      `${GATE_FAILURE_PREFIX}\n${failure.feedback}\nThis output is shortened and masked. If it does not show the problem, run the command yourself. Fix the underlying problem and finish the original task. Preserve its required final report.\n`,
      { mode: run.mode }
    );
    await using stdin = await open(prompt, 'r');
    await rm(run.files.result, { force: true });
    delete gate.recheck;
    io.collector.resetTurn();
    exit = await runAgent({ ...run, spec: { ...run.spec, args } }, supervisor, {
      ...io,
      stdin,
    });
  }
  return { exit, setupError: null };
}
