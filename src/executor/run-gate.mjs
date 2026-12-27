import { open, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';

import { writeFileAtomic } from '#core/atomic-write.mjs';
import { maskDiagnosticBlocks, scrubText } from '#core/scrub.mjs';
import { cutStart, cutText } from '#core/text.mjs';
import {
  GATE_FAILURE_PREFIX,
  summarizeGateFailure,
} from '#web/lib/gate-failure.mjs';

import { checkEnvironment } from './check-environment.mjs';
import { resumeArgs } from './completion-gate.mjs';

/** @import {WrapperRun,Supervisor,AgentIo,ChildExit} from './types.d.ts' */

const TAIL_LIMIT = 48 * 1024;
/** The kept output can start inside a secret, and half of one is not recognized. */
const CUT_MARGIN = 16 * 1024;
const ERROR_MAX = 1800;
const FEEDBACK_MAX = 6000;
const COMMAND_MAX = 250;
const NAME_MAX = 500;

/** How Node.js, Playwright, Jest, Vitest, TAP, pytest and Go name a failed
 * test. Not the output that Jest shows, the sum of ESLint, and tests that TAP
 * expects to fail. */
const FAILED_TEST =
  /^[ \t]*(?!● Console$|✖ \d+ problems? \(|not ok .*# (?:TODO|SKIP)\b)(?:test at|[✖✗✘×●]|not ok|(?:--- )?FAIL(?:ED)?:?) +\S.*/gmu;

/** Says which tests failed and how the output ended. Everything is masked
 * before selecting test names or lines, while header and key boundaries
 * are still present.
 * @param {WrapperRun} run - Launch
 * @param {string[]} command - Failing command and arguments
 * @param {string} outcome - Exit status, signal or launch error
 * @param {string} tail - Bounded end of its output
 * @returns {{ error: string; feedback: string; summary: string; }}
 * A short error, longer repair feedback, and a masked failure summary.
 */
const describeCheck = (run, command, outcome, tail) => {
  /**
   * @param {string} text - From the check
   * @returns {string}
   * Text suitable for persisted and user-facing check diagnostics.
   */
  const clean = text =>
    scrubText(
      // Stripping can join a key that a control sequence had split.
      run.mask.mask(
        stripVTControlCharacters(maskDiagnosticBlocks(run.mask.mask(text)))
      ),
      Infinity,
      run.env.VESPIARY_TOKEN
    );
  const plain = clean(tail)
    .slice(tail.length === TAIL_LIMIT ? CUT_MARGIN : 0)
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
    clean(`${JSON.stringify(command)} (${outcome})`),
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
              tail = (tail + chunk.toString()).slice(-TAIL_LIMIT);
              io.output.write(chunk);
            });
          }
        }
      );
      if (result.code !== 0 || supervisor.reason !== 'exit') {
        return describeCheck(
          run,
          [command, ...args],
          String(
            result.spawnError ??
              result.code ??
              result.signal ??
              supervisor.reason
          ),
          tail
        );
      }
    }
    return null;
  } finally {
    clearTimeout(timer);
  }
};

/** Retry failed checks through the original provider session.
 * @param {WrapperRun} run - Launch
 * @param {Supervisor} supervisor - Child controls
 * @param {AgentIo} io - Streams and collector
 * @param {(launch: WrapperRun, controls: Supervisor, streams: AgentIo) => Promise<ChildExit>} runAgent - Provider runner
 * @returns {Promise<{ exit: ChildExit; setupError: null; gateFailureSummary?: undefined; } | { exit: { code: number; configurationError?: string | null; signal: string | null; errorCode?: string; spawnError: string | null; }; setupError: string; gateFailureSummary: string; }>}
 * The final exit and any failure details left after the repair attempts.
 */
export async function finishGate(run, supervisor, io, runAgent) {
  const gate = run.spec.gate;
  if (!gate) {
    const exit = await runAgent(run, supervisor, io);
    return { exit, setupError: null };
  }
  const recheck = gate.recheck;
  /** @type {ChildExit} */
  let exit;
  if (recheck) {
    exit = { code: 0, signal: null, spawnError: null };
  } else {
    exit = await runAgent(run, supervisor, io);
  }
  for (
    let attempt = 0;
    exit.code === 0 &&
    !exit.configurationError &&
    !io.collector.result().isError &&
    supervisor.reason === 'exit';
    attempt++
  ) {
    const failure = await checkGate(run, supervisor, io);
    if (!failure) {
      return { exit, setupError: null };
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
      `${GATE_FAILURE_PREFIX}\n${failure.feedback}\nFix the underlying problem and finish the original task. Preserve its required final report.\n`,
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
