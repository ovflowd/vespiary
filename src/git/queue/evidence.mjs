import { z } from 'zod';

import { VespiaryError, conflict, isVespiaryError } from '#core/errors.mjs';
import { cutText } from '#core/text.mjs';
import {
  checkRunsSchema,
  evidenceOf,
  judgeTests,
  readerFor,
} from '#executor/check-report.mjs';

import { checkName } from '../check-name.mjs';
import { forPerson, passing } from './failure-cause.mjs';
import { fingerprintsOf, unrun } from './fingerprints.mjs';
import { entryPolicy } from './planned-checks.mjs';
import { rawReport, unconfirmed } from './summary.mjs';
import { assertJudged, withoutReport } from './unjudged.mjs';

/** @import { FailureKind, Job } from '#services/types.d.ts' */
/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Entry} from './merge.mjs' */
/** @import {policyFor} from './policy.mjs' */
/** Failures of the tested commit, unlike those of the base below it. The gate
 * is `job` if the checks reported no result, and `baseline` if the target
 * fails them too.
 * @param {string} message - Failed checks
 * @param {'regression'|'job'} gate - How the checks failed
 * @returns {VespiaryError}
 * A conflict error carrying the check evidence used for repair.
 */
const gateFailure = (message, gate) =>
  new VespiaryError('E_CONFLICT', message, { details: { gate } });

/** @param {unknown} error - Failure while comparing checks
 * @returns {'regression'|'baseline'|'job'|undefined} How the tested commit failed */
export const failedGate = error =>
  isVespiaryError(error) ? /** @type {any} */ (error.details)?.gate : undefined;

const problemTexts = z.array(z.string().max(300)).max(64);

/** A check that could not run on the candidate never passes, even if it cannot
 * run on the target either. Nodes from before 0.3.0-rc.6 only send the exit
 * code of the shell.
 * @param {string[][]} reports - Candidate and target
 * @param {unknown} problems - What the node of the candidate says about each check
 * @param {{checks:string[][],called:(index:number)=>number|string}} of - The commands, and what a message calls each */
function assertRan(
  [results = [], baseline = []],
  problems,
  { checks, called }
) {
  const texts = problemTexts.safeParse(problems).data ?? [];
  const lost = results.flatMap((result, i) => (unrun(result) ? [i] : []));
  /**
   * @param {number} i - Check that could not run
   * @returns {string}
   * The captured diagnostic, or setup guidance if the command never started.
   */
  const explain = i =>
    texts[i] ||
    `${checks[i].join(' ')} did not start in the check job. Add an install step before it`;
  const nowhere = lost.filter(i => unrun(baseline[i]));
  if (nowhere.length) {
    const reasons = new Set(nowhere.map(explain));
    throw forPerson(`Checks could not run. ${[...reasons].join('. ')}`, {
      beyondBatch: true,
    });
  }
  if (lost.length) {
    // The target has every step it needs, so the work is at fault.
    const reasons = new Set(
      lost.map(i => explain(i).replace(/\. Add an? .*$/s, ''))
    );
    throw gateFailure(
      `The target can run checks ${lost.map(called).join(', ')}, but this change cannot. ${[...reasons].join('. ')}`,
      'regression'
    );
  }
}

/** @param {string[]} baseline - One fingerprint per check
 * @param {string[]} result - Same commands on the proposed commit
 * @returns {number[]}
 * One-based positions of failures that differ from the baseline.
 */
export const regressions = (baseline, result) =>
  result.flatMap((v, i) => (v === 'ok' || baseline[i] === v ? [] : [i + 1]));

/** The exit codes of a shell that could not start a command. */
const UNABLE = new Map([
  ['126', 'not executable'],
  ['127', 'command not found'],
]);

/** @param {string} result - Fingerprint of a check
 * @returns {string|undefined} Why its command did not run, if it did not */
export const notRun = result => UNABLE.get(result.split('-', 1)[0]);

/** @param {string[][]} checks - Proposed checks
 * @param {string[]} results - One fingerprint per check
 * @returns {string[]} Why each of them did not run */
export const unable = (checks, results) =>
  results.flatMap((result, i) => {
    const cause = notRun(result);
    return cause ? [`${checkName(checks[i])} could not run: ${cause}`] : [];
  });

/** @param {Job} job - Finished integration
 * @returns {string} Why it left no candidate, without its raw report */
function failureOf({ error, pushError, resultSummary }) {
  const summary = resultSummary?.trim() ?? '';
  const report = rawReport.test(summary) ? unconfirmed : summary;
  return error ?? pushError ?? (report || 'Integration failed');
}

/** @param {Job} job - Finished integration
 * @param {Entry} e - Expected base
 * @param {string} sourceHash - Original remote
 * @param {string} method - History policy */
export function validateIntegration(job, e, sourceHash, method) {
  const m = job.metadata;
  verifyRange(m, e);
  verifyComparison(m, method);
  if (
    job.state !== 'succeeded' ||
    !/^INTEGRATED(?:\r?\n|$)/.test(job.resultSummary ?? '') ||
    m.committed !== true ||
    m.pushed !== true ||
    !z
      .string()
      .regex(/^[a-f0-9]{40}$/)
      .safeParse(m.commit).success ||
    (method === 'squash' ? m.commits !== 1 : !(m.commits > 0)) ||
    m.baseCommit !== e.base ||
    !z
      .string()
      .regex(/^(?!-)(?!.*\.\.)[\w./-]+$/)
      .safeParse(m.mergeBranch).success ||
    m.mergeSource !== sourceHash
  ) {
    throw conflict(failureOf(job));
  }
  e.branch = m.mergeBranch;
  e.candidate = m.commit;
}
/** Limits of a job that the checks of the target kept.
 * @type {Partial<Record<FailureKind,string>>} */
const limits = {
  timeout: 'took longer than a job may run',
  memory: 'ran out of memory',
  tasks: 'started more processes than a job may have',
};

/** The target ran the same commands before, so a change that ends them is at
 * fault. The target itself is no fault of the change.
 * @param {Job} job - Checks that failed as a whole
 * @param {'target'|'change'} part - What they tested
 * @returns {VespiaryError} The error to throw */
function unfinished({ error, failureKind }, part) {
  const reason = error ?? 'Missing check results';
  if (part === 'change') {
    const limit = failureKind && limits[failureKind];
    return gateFailure(
      limit
        ? `The checks of this change ${limit}, unlike those of the target`
        : reason,
      'job'
    );
  }
  return passing(reason)
    ? conflict(reason)
    : forPerson(
        `The checks of the target did not finish: ${cutText(reason.replace(/[.\s]+$/, ''), 300)}. Fix that, then retry`,
        { beyondBatch: true }
      );
}

/** @param {Job} job - Checks that succeeded as a job
 * @param {{ref:string|undefined,count:number,sourceHash:string}} expected - Tested commit, number of checks and original remote
 * @returns {string[]|undefined} One result per check, if it has them all for this commit */
function reportOf({ metadata }, { ref, count, sourceHash }) {
  const report = fingerprintsOf(metadata.mergeReport, count);
  return metadata.baseCommit === ref && metadata.mergeSource === sourceHash
    ? report
    : undefined;
}

/** @param {string[][]} reports - Candidate, and target if it was tested
 * @param {Pick<Awaited<ReturnType<typeof policyFor>>,'checks'|'pauseOnRedBase'>} policy - Check requirements
 * @returns {boolean} Whether the result depends on a target nobody tested */
const needsTarget = ([results, baseline], { checks, pauseOnRedBase }) =>
  checks.length > 0 &&
  !baseline &&
  (pauseOnRedBase || results.some(result => result !== 'ok'));

/** A change that passes never needed the target. With test readers the target
 * runs first all the same, so losing that run must not hold such a change.
 * @param {ModuleContext} ctx - Leader
 * @param {Entry} e - Work
 * @param {Awaited<ReturnType<typeof policyFor>>} policy - Checks
 * @param {{job:Job,sourceHash:string}} checked - A check job of the entry
 * @returns {Promise<'wait'|'passed'|undefined>} Whether to go on without it */
async function withoutTarget(ctx, e, policy, { job, sourceHash }) {
  const [target, id] = e.checks ?? [];
  const read = policy.checks.some(argv => readerFor(argv, policy.checkReaders));
  const lost = job.id === target && id && job.state !== 'succeeded';
  if (!lost || !read || policy.pauseOnRedBase) {
    return;
  }
  const change = await ctx.services.jobs.get(id);
  if (['queued', 'leased', 'running'].includes(change.state)) {
    return 'wait';
  }
  const count = policy.checks.length;
  const report = reportOf(change, { ref: e.candidate, count, sourceHash });
  const green = report?.every(result => result === 'ok');
  if (change.state === 'succeeded' && green) {
    return 'passed';
  }
}

/** The check of the candidate is always the last one. That of the target comes
 * before it, once somebody needs it.
 * @param {ModuleContext} ctx - Leader
 * @param {Entry} e - Work
 * @param {Awaited<ReturnType<typeof policyFor>>} queue - Checks
 * @param {string} sourceHash - Original remote
 * @returns {Promise<boolean>} Whether nobody can judge the candidate before the target is tested too */
export async function compare(ctx, e, queue, sourceHash) {
  const policy = entryPolicy(queue, e);
  const count = policy.checks.length;
  const { jobs } = ctx.services;
  const ids = e.checks ?? [];
  if (count && !ids.length) {
    throw conflict('Missing check jobs');
  }
  const alone = ids.length === 1;
  const reports = [];
  const runs = [];
  let problems;
  for (const id of ids) {
    const job = await jobs.get(id);
    if (['queued', 'leased', 'running'].includes(job.state)) {
      return false;
    }
    const part = id === ids.at(-1) ? 'change' : 'target';
    const without = await withoutTarget(ctx, e, policy, { job, sourceHash });
    if (without === 'wait') {
      return false;
    }
    if (without === 'passed') {
      runs.push([]);
      reports.push([]);
      continue;
    }
    await assertJudged(ctx, job, part);
    if (job.state !== 'succeeded') {
      if (alone) {
        return true;
      }
      throw unfinished(job, part);
    }
    if (part === 'change') {
      await doubtSatellite(ctx, e, job);
    }
    const ref = part === 'change' ? e.candidate : e.base;
    const report = reportOf(job, { ref, count, sourceHash });
    if (!report) {
      const missing = await withoutReport(ctx, job);
      throw missing;
    }
    runs.push(commandRuns(job.metadata.checkRuns, policy.checkReaders));
    reports.push(report);
    problems = job.metadata.checkProblems;
  }
  reports.reverse();
  if (needsTarget(reports, policy)) {
    return true;
  }
  evaluate(e, reports, policy, { runs, problems });
  return false;
}
/** A shortened list leaves more weight on each check that ran, so a satellite's
 * word alone lands nothing without a person.
 * @param {ModuleContext} ctx - Leader
 * @param {Entry} e - Work
 * @param {Job} job - Checks of its candidate */
async function doubtSatellite(ctx, e, job) {
  if (!e.ran || e.needsLook) {
    return;
  }
  const trusted = await ctx.services.checkHistory.trustedNodes();
  if (!job.leaseNode || !trusted.has(job.leaseNode)) {
    e.needsLook =
      'Needs you: a satellite ran the checks of a shortened list of steps.';
  }
}
/** @param {Entry} e - Candidate
 * @param {string[][]} reports - Candidate, and target unless the candidate passed without it
 * @param {Awaited<ReturnType<typeof policyFor>>} policy - Check requirements
 * @param {{runs:CheckRun[][],problems:unknown}} details - Command evidence
 */
function evaluate(e, reports, policy, { runs, problems }) {
  const [results = [], baseline = []] = reports;
  e.checkedHead = e.candidate;
  e.checkedBase = e.base;
  e.results = results;
  e.baseline = policy.checks.length ? reports[1] : [];
  // A person counts along the project's checks, which other ones than those
  // that ran would not match.
  const called = /** @type {(index:number)=>number|string} */ (
    index => (e.ran ? checkName(policy.checks[index]) : index + 1)
  );
  const list = /** @type {(positions:number[])=>string} */ (
    positions => positions.map(i => called(i - 1)).join(', ')
  );
  assertRan(reports, problems, { checks: policy.checks, called });
  for (const [index, argv] of policy.checks.entries()) {
    if (!readerFor(argv, policy.checkReaders)) {
      continue;
    }
    compareItems(runs, reports, { index, called: called(index) });
  }
  if (policy.pauseOnRedBase && baseline.some(v => v !== 'ok')) {
    throw forPerson('Base checks failed');
  }
  const inherited = policy.allowBaselineFailures
    ? []
    : regressions([], results).filter(i => baseline[i - 1] !== 'ok');
  const failures = regressions(baseline, results).filter(
    i => !inherited.includes(i)
  );
  const reasons = [
    failures.length && `New failures in checks ${list(failures)}`,
    inherited.length &&
      `The target itself fails checks ${list(inherited)}, which this queue does not allow. Fix the target first`,
  ].filter(Boolean);
  if (reasons.length) {
    const reason = reasons.join('. ');
    throw inherited.length
      ? forPerson(reason, { gate: 'baseline', beyondBatch: true })
      : gateFailure(reason, 'regression');
  }
  e.state = 'needs decision';
  // It says why an earlier try ended.
  delete e.reason;
}

/** An older executor compared only the net change of a repaired rebase.
 * @param {Job['metadata']} m - Integration evidence
 * @param {string} method - History policy */
function verifyComparison({ replay }, method) {
  if (method === 'rebase' && replay?.equivalent === false && !replay.applied) {
    throw conflict(
      'The repair was not compared commit by commit. Retry to build a new candidate'
    );
  }
}

/** @param {Job['metadata']} m - Integration evidence
 * @param {Entry} e - Expected range */
function verifyRange(m, e) {
  // Entries from before the upgrade may hold a candidate written by an agent,
  // and the range can shrink after a candidate was built from the wider one.
  if (
    m.deterministic !== true ||
    !e.reviewedBase ||
    m.reviewedBase !== e.reviewedBase ||
    m.mergeHead !== e.head
  ) {
    throw conflict(
      'Missing or mismatched reviewed range. Retry to build a new candidate'
    );
  }
}

/** Malformed evidence must not silently disable the configured comparison.
 * @param {unknown} value - Stored measurements
 * @param {Parameters<typeof readerFor>[1]} readers - Configured readers
 * @returns {CheckRun[]} Valid attempts or an older node's empty evidence */
function commandRuns(value, readers) {
  const attempts = checkRunsSchema.safeParse(value ?? []);
  if (!attempts.success && readers?.length) {
    throw gateFailure('Invalid test report', 'regression');
  }
  return attempts.data ?? [];
}

/** @import { CheckRun } from '#executor/check-report.mjs' */
/** Apply the same item comparison again on the leader before the push.
 * @param {CheckRun[][]} runs - Target and candidate
 * @param {string[][]} reports - Candidate and target fingerprints
 * @param {{index:number,called:number|string}} check - Command under review */
function compareItems(runs, reports, { index, called }) {
  const base = runs[0].find(r => r.index === index);
  const attempts = runs[1]?.filter(r => r.index === index) ?? [];
  const [first, retry] = attempts;
  if (!base || !reported(base, reports[1][index], attempts)) {
    return;
  }
  if (!consistent(attempts.at(-1), reports[0][index]) || attempts.length > 2) {
    throw gateFailure(
      `Missing or inconsistent test results in check ${called}`,
      'regression'
    );
  }
  const verdict = judgeTests(
    evidenceOf(base),
    evidenceOf(first),
    evidenceOf(retry),
    retry?.state === 'flaky' ? [] : undefined
  );
  if (
    verdict.state === 'blocked' ||
    verdict.state === 'retry' ||
    (retry && verdict.state !== 'flaky')
  ) {
    throw gateFailure(
      `New failure or incomplete test report in check ${called}`,
      'regression'
    );
  }
  reports[0][index] = verdict.known.length ? reports[1][index] : 'ok';
}

/** Without a report of the target, or from a node or for a check that keeps
 * none, the fingerprints decide as before.
 * @param {CheckRun} base - Target run
 * @param {string} fingerprint - Of the target
 * @param {CheckRun[]} attempts - Runs of the change
 * @returns {boolean} Whether there are tests to compare */
const reported = (base, fingerprint, [first, retry]) =>
  consistent(base, fingerprint) &&
  Boolean(first) &&
  Boolean(retry || !first.oversize);

/** A crash or unexplained exit cannot count as a set of test failures.
 * @param {CheckRun|undefined} run - Last attempt of one command
 * @param {string} fingerprint - Original command result
 * @returns {boolean} Whether both sources agree */
function consistent(run, fingerprint) {
  if ((!run?.compact && !run?.tests) || run.reason !== 'exit') {
    return false;
  }
  const red = run.compact
    ? run.compact.failures.length > 0
    : run.tests?.some(t => t.status === 'failed');
  return (
    run.code === Number(red) &&
    (red ? fingerprint.startsWith('1-') : fingerprint === 'ok')
  );
}
