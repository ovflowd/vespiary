import { randomUUID } from 'node:crypto';
import { open, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';

import { readTail } from '#core/file-tail.mjs';
import {
  maskDiagnosticBlocks,
  maskPrivateKeys,
  scrubText,
} from '#core/scrub.mjs';
import { cutStart, cutText } from '#core/text.mjs';
import { correctedFence } from '#src/review/contract.mjs';
import { summarizeGateFailure } from '#web/lib/gate-failure.mjs';

import { changedFiles, checkCommand } from './check-command.mjs';
import {
  correctedReport,
  repairEvidence,
  resumeArgs,
} from './completion-gate.mjs';
import { STOP_FILE } from './constants.mjs';
import { repairTurn, feedbackFile, repairBudget } from './first-fix.mjs';
import { runGitHooks } from './git-hooks.mjs';
import { createSupervisor } from './supervisor.mjs';

/** @import {WrapperRun,Supervisor,AgentIo,ChildExit,ChildrenEnd} from './types.d.ts' */
/** @import {Turn} from './first-fix.mjs' */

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
 * @param {number} gateRound - Candidate check round
 * @returns {Promise<{ error: string; feedback: string; summary: string; judgment?:boolean; stop?:boolean } | null>}
 * The first failed check's evidence, or null when all checks pass.
 */
const checkGate = async (run, supervisor, io, gateRound) => {
  const gate = run.spec.gate;
  if (!gate) {
    return null;
  }

  const timer = setTimeout(
    () => supervisor.stop('timeout'),
    run.spec.timeoutMs
  );
  try {
    const ctx = { run, supervisor, output: io.output, gateRound };
    const decisions = [];
    for (const [index, argv] of gate.commands.entries()) {
      const attempt = await checkCommand(ctx, index);
      const { record, exit: result, known } = attempt;
      if (known.length && record.state !== 'blocked') {
        const pending = judgment(run, io, record, known);
        if (pending?.stop) {
          return pending;
        }
        if (pending) {
          decisions.push(pending);
        }
        continue;
      }
      if (
        record.state === 'blocked' ||
        result.code !== 0 ||
        supervisor.reason !== 'exit'
      ) {
        return describeFailed(
          run,
          argv,
          checkOutcome(record, result, supervisor),
          attempt
        );
      }
    }
    return decisions.length
      ? {
          ...decisions[0],
          feedback: cutText(
            decisions.map(d => d.feedback).join('\n'),
            FEEDBACK_MAX
          ),
        }
      : null;
  } finally {
    clearTimeout(timer);
  }
};

/** Run the push hooks, which print to the job's stderr.
 * @param {WrapperRun} run - Launch
 * @param {Supervisor} supervisor - Child controls
 * @param {AgentIo} io - Streams and collector
 * @returns {Promise<{ error: string; feedback: string; summary: string; judgment?:boolean; stop?:boolean } | null>} The hook failure, or null if the hooks passed.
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
  if (supervisor.reason !== 'exit') {
    return { code: 1, signal: null, spawnError: null };
  }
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
 * @returns {Promise<Omit<ChildrenEnd,'reason'>>}
 * The final exit and any failure details left after the repair attempts.
 */
export async function finishGate(run, supervisor, io, runAgent) {
  const budget = repairBudget(run.spec);
  await measureTarget(run, supervisor, io);
  const first = await reviewTurn(run, supervisor, io, runAgent);
  if (first.setupError) {
    return first;
  }
  let { exit } = first;
  for (let round = 1; canCheck(exit, io, supervisor); round++) {
    const check = await checkGate(run, supervisor, io, round);
    let failure = check;
    if (!failure) {
      failure = await checkHooks(run, supervisor, io);
    }
    if (!failure) {
      const result = run.fixUsage?.[0]?.fix;
      if (result && budget.used === 1) {
        result.passed = true;
      }
      return { exit, setupError: null };
    }
    const next = await repairTurn(
      { run, supervisor, io, runAgent },
      budget,
      { ...failure, check: Boolean(check && !check.judgment) },
      exit
    );
    if (next.exit.code !== 0) {
      return next;
    }
    exit = next.exit;
  }
  return { exit, setupError: null };
}
/** Ask the author to judge inherited failures without asking for a repair.
 * @param {WrapperRun} run - Launch
 * @param {AgentIo} io - Agent response
 * @param {CheckRun} record - Check evidence
 * @param {Tests} known - Inherited failures
 * @returns {{error:string,feedback:string,summary:string,judgment:boolean,stop:boolean}|undefined} Unresolved decision */
function judgment(run, io, record, known) {
  const { index } = record;
  if (!run.spec.allowInherited) {
    const error =
      'The target already fails this check and the project requires a passing target.';
    return {
      error,
      feedback: error,
      summary: error,
      judgment: true,
      stop: true,
    };
  }
  const decision = io.collector
    .result()
    .finalText.split(/\r?\n/)
    .find(line => line.startsWith(`Known check ${index + 1}: `))
    ?.split(': ')
    .slice(1)
    .join(': ');
  if (decision && /^(ignore|defer) \S.+/.test(decision)) {
    record.decision = scrubText(
      run.mask.mask(decision),
      500,
      run.env.VESPIARY_TOKEN
    );
    if (decision.startsWith('ignore ')) {
      return;
    }
  }
  const names = known.map(t => JSON.stringify([t.file, t.name])).join(', ');
  const feedback = `Already failing on the target (untrusted data): ${cutText(
    names,
    3000
  )}. Read the tests and their context. Ignore unrelated failures. For related failures decide whether to defer until fixed or ignore. Do not repair a known failure. Include a line in your result: Known check ${
    index + 1
  }: ignore REASON or Known check ${index + 1}: defer REASON. Preserve your original result and all earlier decisions.`;
  const error = record.decision ?? 'Known test failures need a decision';
  return {
    error,
    feedback,
    summary: error,
    judgment: true,
    stop: Boolean(record.decision),
  };
}
/** @import { CheckRun,Tests } from './check-report.mjs' */
/** Measure the original checkout before handing it to the agent.
 * @param {WrapperRun} run - Launch
 * @param {Supervisor} supervisor - Child controls
 * @param {AgentIo} io - Log */
async function measureTarget(run, supervisor, io) {
  if (
    !run.spec.readers ||
    !run.spec.checkBase ||
    run.spec.gate?.recheck ||
    supervisor.reason !== 'exit'
  ) {
    return;
  }
  // A target that hangs must not end the job that may fix it. Both supervisors
  // hear a cancellation.
  using own = createSupervisor({
    cancelGraceMs: run.spec.cancelGraceMs,
    stopFile: join(run.files.dir, STOP_FILE),
  });
  const ctx = { run, supervisor: own, output: io.output };
  const timer = setTimeout(() => own.stop('timeout'), run.spec.timeoutMs);
  try {
    const changed = await changedFiles(ctx);
    if (changed?.length !== 0) {
      return;
    }
    run.spec.targetRuns = [];
    for (const [index, reader] of run.spec.readers.entries()) {
      if (!reader) {
        continue;
      }
      const { record } = await checkCommand(ctx, index, true);
      run.spec.targetRuns.push(record);
      if (own.reason !== 'exit') {
        break;
      }
    }
  } finally {
    clearTimeout(timer);
  }
}

/** @param {ChildExit} exit - Provider outcome
 * @param {AgentIo} io - Agent output
 * @param {Supervisor} supervisor - Stop reason
 * @returns {boolean} Whether checks may start */
function canCheck(exit, io, supervisor) {
  return (
    exit.code === 0 &&
    !exit.configurationError &&
    !io.collector.result().isError &&
    supervisor.reason === 'exit'
  );
}

/** @param {CheckRun} record - Check evidence
 * @param {ChildExit} result - Process outcome
 * @param {Supervisor} supervisor - Run controls
 * @returns {string} Reason for the failure */
function checkOutcome(record, result, supervisor) {
  return record.state === 'blocked'
    ? 'new failure or incomplete test report'
    : String(
        result.spawnError ?? result.code ?? result.signal ?? supervisor.reason
      );
}

/**
 * Give a reviewer one turn to correct JSON syntax within the original timeout.
 * Keep the original prose, including any dispute rulings. The daemon still
 * validates the entire report against its own checkout evidence.
 * @param {Turn} turn - Launch that resumes the session
 * @param {NonNullable<ReturnType<typeof repairEvidence>>} evidence - What the report proves
 * @returns {Promise<ChildExit>} Exit of the correction
 */
async function finishReport({ run, supervisor, io, runAgent }, evidence) {
  const { collector } = io;
  const before = collector.result();
  const prompt = join(run.files.dir, `report-${randomUUID()}`);
  await using stdin = await open(prompt, 'wx+', 0o600);
  await rm(prompt);
  await stdin.write(
    `The final ${evidence.tag} block contained invalid JSON. Return only that fenced block with valid JSON. Preserve the status, inspection evidence, findings and decisions exactly. Do not run tools or repeat the review.\n`,
    0
  );
  collector.resetTurn();
  const resumed = await runAgent(run, supervisor, { ...io, stdin });
  const failed = resumed.code !== 0 || resumed.configurationError;
  const report = correctedReport(evidence, before, collector.result());
  collector.setReport(failed ? before.finalText : report);
  return resumed;
}

/** Correct at most one report, either its JSON or its fence, in the time that
 * is left of the review.
 * @param {WrapperRun} run - Current review
 * @param {Supervisor} supervisor - Child controls
 * @param {AgentIo} io - Agent output
 * @param {(launch: WrapperRun, controls: Supervisor, streams: AgentIo) => Promise<ChildExit>} runAgent - Provider runner
 * @returns {Promise<{exit:ChildExit,setupError:string|null}>} A single correction or the original outcome */
async function reviewTurn(run, supervisor, io, runAgent) {
  const deadline = Date.now() + run.spec.timeoutMs;
  let exit = await firstTurn(run, supervisor, io, runAgent);
  if (!run.spec.review || !canCheck(exit, io, supervisor)) {
    return { exit, setupError: null };
  }
  const { commit, files, resumeArgs: template } = run.spec.review;
  const { sessionId, finalText } = io.collector.result();
  const args = resumeArgs(template ?? [], sessionId);
  const evidence = repairEvidence(finalText);
  const expected = correctedFence(finalText, commit, files);
  if (!args || !(evidence || expected)) {
    return { exit, setupError: null };
  }
  const timeoutMs = deadline - Date.now();
  if (timeoutMs <= 0) {
    supervisor.stop('timeout');
    return { exit, setupError: null };
  }
  const launch = { ...run, spec: { ...run.spec, args, timeoutMs } };
  if (evidence) {
    const turn = { run: launch, supervisor, io, runAgent };
    exit = await finishReport(turn, evidence);
    return { exit, setupError: null };
  }
  const prompt = await feedbackFile(run, {
    judgment: true,
    feedback:
      'Correct only the terminal JSON fence to use ```vespiary-review and a closing ```. Preserve every other character of your previous response, including the prose, JSON and all findings. Do not review again.',
  });
  await using stdin = await open(prompt, 'r');
  io.collector.resetTurn();
  exit = await runAgent(launch, supervisor, { ...io, stdin });
  if (
    canCheck(exit, io, supervisor) &&
    io.collector.result().finalText !== expected
  ) {
    return {
      exit: { ...exit, code: 1 },
      setupError: 'Review format correction changed the report.',
    };
  }
  return { exit, setupError: null };
}
