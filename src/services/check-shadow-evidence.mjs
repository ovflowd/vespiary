import { hash } from 'node:crypto';

import { sameTestCoverage } from '#executor/check-evidence.mjs';
import {
  checkRunsSchema,
  evidenceOf,
  failuresOf,
  judgeTests,
} from '#executor/check-report.mjs';
import { subsetArgument } from '#executor/check-selection.mjs';
import { fromJson } from '#store/columns.mjs';

/** @import {Checks, Shadow, selection} from '#executor/check-selection.mjs' */
/** @import {CheckRun} from '#executor/check-report.mjs' */
/** @import {Row} from '#store/types.d.ts' */

/** Measure one command using its final round and matched target evidence.
 * @param {CheckRun[]} candidate - Candidate attempts for the command
 * @param {CheckRun|undefined} target - Target run for the same command and position
 * @param {Checks[number]['reader']} reader - Effective reader
 * @returns {{complete:boolean,failures:string[]}} Comparable result
 */
function fresh(candidate, target, reader) {
  const [first, retry] = candidate;
  if (
    !first ||
    candidate.length > 2 ||
    candidate.some(r => !validAttempt(r, reader))
  ) {
    return { complete: false, failures: [] };
  }
  if (!reader) {
    return {
      complete: !retry && !first.state && first.code === 0,
      failures: [],
    };
  }
  if (!target || !validAttempt(target, reader)) {
    return { complete: false, failures: [] };
  }
  return compareReports(target, first, retry);
}

/** @param {CheckRun} target - Pinned target run
 * @param {CheckRun} first - First candidate attempt
 * @param {CheckRun|undefined} retry - Retry from the same gate round
 * @returns {{complete:boolean,failures:string[]}} Verdict supported by the reports */
function compareReports(target, first, retry) {
  const incomplete = { complete: false, failures: [] };
  const old = evidenceOf(target);
  const current = evidenceOf(first);
  if (!old || !current) {
    return incomplete;
  }
  // The runner's retry state attests that the failing file was unchanged.
  // Recheck the reports here since older workers can send partial evidence.
  const compared = judgeTests(old, current, undefined, []);
  if (!retry) {
    const complete =
      (compared.state === 'passed' || compared.state === 'inherited') &&
      first.state === compared.state;
    return { complete, failures: [] };
  }
  return first.state === 'retry' &&
    compared.state === 'retry' &&
    first.index === retry.index
    ? repeatFailures(old, current, retry)
    : incomplete;
}

/** @param {CheckRun} attempt - Measured exit
 * @param {Checks[number]['reader']} reader - Effective reader
 * @returns {boolean} Whether this is a normal exit with the expected reader */
function validAttempt(attempt, reader) {
  return (
    attempt.reason === 'exit' &&
    !attempt.oversize &&
    (attempt.reader === undefined || attempt.reader === (reader ?? null))
  );
}

/** @param {NonNullable<ReturnType<typeof evidenceOf>>} old - Target report
 * @param {NonNullable<ReturnType<typeof evidenceOf>>} current - First attempt
 * @param {CheckRun} retry - Second attempt
 * @returns {{complete:boolean,failures:string[]}} Whether the retry proves a result */
function repeatFailures(old, current, retry) {
  const again = evidenceOf(retry);
  if (!again || !sameTestCoverage(current, again)) {
    return { complete: false, failures: [] };
  }
  if (retry.state === 'flaky') {
    return {
      complete: judgeTests(old, current, again, []).state === 'flaky',
      failures: [],
    };
  }
  if (
    retry.state !== 'blocked' ||
    judgeTests(old, again, undefined, []).state !== 'retry'
  ) {
    return { complete: false, failures: [] };
  }
  const prior = new Set(failuresOf(old).map(t => t.id));
  const repeated = new Set(failuresOf(again).map(t => t.id));
  const failures = failuresOf(current)
    .filter(test => !prior.has(test.id) && repeated.has(test.id))
    .map(test => test.file);
  return { complete: failures.length > 0, failures };
}

/** @param {Checks} checks - Full declared list
 * @param {CheckRun[]} runs - Recorded attempts
 * @param {Shadow['base']} base - Pinned comparison base
 * @param {ReturnType<typeof selection>} proposal - Draft simulation
 * @returns {{missed:string[],savedMs:number,complete:boolean,failed:boolean}} Observed omissions */
export function measure(checks, runs, base, proposal) {
  let savedMs = 0,
    complete = true,
    failed = false;
  const missed = [];
  for (const check of checks) {
    const id = hash('sha256', JSON.stringify(check.command));
    const attempts = runs.filter(
      r => r.commandId === id && (!check.reader || (base && r.base === base))
    );
    const candidate = attempts.filter(r => r.state !== 'target');
    const target = attempts.find(
      r => r.state === 'target' && r.index === candidate[0]?.index
    );
    const result = fresh(candidate, target, check.reader);
    const { failures } = result;
    complete &&= result.complete;
    failed ||= failures.length > 0;
    const selected = proposal.selected.find(c => c.name === check.name);
    if (proposal.mode === 'full') {
      continue;
    }
    if (!selected) {
      savedMs += candidate.reduce((sum, r) => sum + r.durationMs, 0);
    }
    if (
      failures.some(file => {
        // The report names files relative to the same cwd as the arguments.
        const arg = subsetArgument(file);
        return (
          !selected ||
          (selected.files && (!arg || !selected.files.includes(arg)))
        );
      })
    ) {
      missed.push(check.name);
    }
  }
  return { missed, savedMs, complete, failed };
}

/** Separate target jobs are paired only by the queue's original comparison.
 * @param {Row} row - Held lease
 * @param {Shadow} shadow - Recorded base
 * @param {unknown} evidence - Check attempts
 * @returns {CheckRun[]} Comparison and candidate measurements */
export function attemptsFor(row, shadow, evidence) {
  const recorded = checkRunsSchema.safeParse(evidence).data ?? [];
  const runs = recorded.filter(
    r => r.base === undefined || r.base === shadow.base
  );
  if (row.created_by !== 'merge-queue') {
    const final = Math.max(0, ...recorded.map(r => r.gateRound ?? 0));
    return runs.filter(
      r => r.state === 'target' || (final > 0 && r.gateRound === final)
    );
  }
  const { comparison } = fromJson(row.metadata, {});
  if (!shadow.base || !comparison || comparison.checkBase !== shadow.base) {
    return runs;
  }
  const prior = checkRunsSchema.safeParse(comparison.targetRuns).data ?? [];
  return [
    ...prior.map(r => ({
      ...r,
      base: shadow.base,
      state: /** @type {const} */ ('target'),
    })),
    ...runs,
  ];
}
