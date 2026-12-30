import { randomUUID } from 'node:crypto';
import { open, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual, stripVTControlCharacters } from 'node:util';

import { writeFileAtomic } from '#core/atomic-write.mjs';
import { maskDiagnosticBlocks, scrubText } from '#core/scrub.mjs';
import { cutStart, cutText } from '#core/text.mjs';
import { malformedJson, readBlock } from '#src/review/contract.mjs';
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
/** A first line, which lost its start if the output did. That may have been the
 * only sign that the rest of it is a secret. */
const FIRST_LINE = /^.*\s*/;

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
 * @param {{tail:string,cut:boolean}} end - Bounded end of its output, and whether the start of the output is left out of it
 * @returns {{ error: string; feedback: string; summary: string; }}
 * A short error, longer repair feedback, and a masked failure summary.
 */
const describeCheck = (run, command, outcome, { tail, cut }) => {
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
        return describeCheck(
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

const reportTags = /^```(vespiary-review|vespiary-triage)\r?$/gm;

/** Parse the original tokens with just the omitted outer brace added.
 * @param {string} report - Original reviewer output
 * @returns {{ tag:string, fence:string, prefix:string, value:unknown }|undefined}
 * The terminal block and its provable contents
 */
function repairEvidence(report) {
  const opening = [...report.matchAll(reportTags)].at(-1);
  if (!opening || readBlock(report, opening[1]).reason !== malformedJson) {
    return;
  }
  const tag = opening[1];
  const appended = report.trimEnd().replace(/```$/, '}\n```');
  const expected = readBlock(appended, tag);
  if (!expected.reason) {
    return {
      tag,
      fence: opening[0].trimEnd(),
      prefix: report.slice(0, opening.index),
      value: expected.value,
    };
  }
}

/** Check the whole retained report, including prose and the combined size.
 * @param {NonNullable<ReturnType<typeof repairEvidence>>} evidence - Original evidence
 * @param {string} reply - Correction from the same session
 * @returns {boolean} Whether the reply only repairs the JSON syntax
 */
function preservesReport({ tag, fence, prefix, value }, reply) {
  const corrected = readBlock(prefix + reply, tag);
  return (
    reply.split(/\r?\n/, 1)[0] === fence &&
    [...reply.matchAll(reportTags)].length === 1 &&
    !corrected.reason &&
    isDeepStrictEqual(value, corrected.value)
  );
}

/**
 * Give a reviewer one turn to correct JSON syntax within the original timeout.
 * Keep the original prose, including any dispute rulings. The daemon still
 * validates the entire report against its own checkout evidence.
 * @param {WrapperRun} run - Launch
 * @param {Supervisor} supervisor - Child controls
 * @param {AgentIo} io - Streams and collector
 * @param {(launch: WrapperRun, controls: Supervisor, streams: AgentIo) => Promise<ChildExit>} runAgent - Provider runner
 * @returns {Promise<ChildExit>} Exit of the last turn
 */
async function finishReport(run, supervisor, io, runAgent) {
  const deadline = Date.now() + run.spec.timeoutMs;
  const exit = await runAgent(run, supervisor, io);
  const template = run.spec.review?.resumeArgs;
  if (
    !template ||
    exit.code !== 0 ||
    exit.configurationError ||
    supervisor.reason !== 'exit'
  ) {
    return exit;
  }
  const { collector } = io;
  const { finalText, sessionId, isError } = collector.result();
  const args = resumeArgs(template, sessionId);
  if (!args || isError) {
    return exit;
  }
  const evidence = repairEvidence(finalText);
  if (!evidence) {
    return exit;
  }
  const prompt = join(run.files.dir, `report-${randomUUID()}`);
  await using stdin = await open(prompt, 'wx+', 0o600);
  await rm(prompt);
  await stdin.write(
    `The final ${evidence.tag} block contained invalid JSON. Return only that fenced block with valid JSON. Preserve the status, inspection evidence, findings and decisions exactly. Do not run tools or repeat the review.\n`,
    0
  );
  const timeoutMs = deadline - Date.now();
  if (timeoutMs <= 0) {
    supervisor.stop('timeout');
    return exit;
  }
  collector.resetTurn();
  const resumed = await runAgent(
    { ...run, spec: { ...run.spec, args, timeoutMs } },
    supervisor,
    { ...io, stdin }
  );
  const reply = collector.result();
  const same =
    resumed.code === 0 &&
    !resumed.configurationError &&
    !reply.isError &&
    reply.sessionId === sessionId &&
    preservesReport(evidence, reply.finalText);
  collector.setReport(same ? evidence.prefix + reply.finalText : finalText);
  return resumed;
}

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
    const exit = await finishReport(run, supervisor, io, runAgent);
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
    // The stop ended the check, so its result says nothing about the work.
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
