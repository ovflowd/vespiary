import { hash } from 'node:crypto';

import { VERSION } from '#core/version.mjs';
import { reportProblem } from '#src/review/contract.mjs';

import { endAlerts } from '../alert-lifecycle.mjs';
import { MAX_CONNECTION_REQUEUES } from '../constants.mjs';
import { noRefusalTarget } from '../queue/refusal-targets.mjs';
import { waitingForRetry } from '../queue/retry-cause.mjs';
import { matchingRule, standingReasons } from '../standing-approvals.mjs';
import { latestPinnedReview, reviewStage } from './dispatch.mjs';
import { escalate, requestReview, requestTriage } from './owner.mjs';
import { retireParked, save } from './state.mjs';

/** @import { Round } from './prompts.mjs' */
/** @import {Context} from './autopilot.mjs' */
/** @import {Job} from '../types.d.ts' */

// Match standalone provider diagnostics, including legacy jobs that stored
// the diagnostic as the entire reply. Review findings are free-form prose.
const policyRefusal =
  /^(?:error: )?(?:content_policy_violation|(?:your prompt|prompt or output) (?:was )?flagged as a possible security risk|the provider (?:flagged this output as a possible security risk|refused this output due to a policy violation))\.?$/i;

// The executor prepends these fields to a structured error and may append
// stderr after a colon. Only test the diagnostic immediately after the prefix.
const runnerDiagnostic =
  /^(?:the agent reported an error: (?:exit code \d+: )?|exit code \d+: )((?:error: )?[^:\r\n]+)(?:: |$)/i;

/**
 * @param {Context} ctx - Current work
 * @returns {boolean} Whether the review loop should handle this failed fix.
 */
export function shouldRecoverFix({ work, root }) {
  return (
    ['failed', 'cancelled'].includes(work.state) ||
    (work.id !== root.id &&
      work.state === 'parked' &&
      !waitingForRetry(work) &&
      ['attempts', 'target'].includes(String(work.metadata.parkReason)))
  );
}

/** @param {Job} job - Failed or invalid review
 * @param {string|undefined} report - Complete reply, if stored
 * @returns {boolean} Whether the provider supplied a policy diagnostic
 */
function declinedByProvider(job, report) {
  const error = job.error?.trim() ?? '';
  const diagnostic = runnerDiagnostic.exec(error)?.[1] ?? '';
  return [error, diagnostic, (report ?? job.resultSummary ?? '').trim()].some(
    text => policyRefusal.test(text)
  );
}

/** @param {Job} job - Unleaseable review retry
 * @returns {boolean} Whether lease routing exhausted the independent targets
 */
const noIndependentModel = job =>
  job.state === 'parked' &&
  Boolean(job.metadata.refusalRetryOf) &&
  job.error === noRefusalTarget;

/** Retry failed jobs and refused reports independently of the review round budget.
 * @param {Context} ctx - Locked work
 * @param {Job} job - Failed review
 * @param {Round} [round] - Ordinary or tie-break attempt, absent for triage
 * @param {string} [report] - Full reply when available
 * @returns {Promise<void>} Settles once the retry or the stuck state is stored.
 */
export async function failedReview(ctx, job, round, report = round?.report) {
  const { data, deps } = ctx;
  if (waitingForRetry(job)) {
    return;
  }
  if (noIndependentModel(job)) {
    await retireParked(ctx, job);
    delete data.triageId;
    return escalate(ctx, noRefusalTarget);
  }
  const refused = declinedByProvider(job, report);
  if (data.retryAt) {
    delete data.retryAt;
    await retireParked(ctx, job);
    const retry = refused ? { ...ctx, refused: job } : ctx;
    return round ? requestReview(retry, true) : requestTriage(retry);
  }
  const problem = inspectionProblem(ctx, job, { refused, round, report });
  const declined = problem === 'declined';
  const failures = recordFailure(data, job, { refused, declined, round });
  const final = finalFailure(job, round, problem);
  if (final) {
    delete data.triageId;
    return save(ctx, 'stuck', final);
  }
  const spent = spentRetries(job, failures);
  if (spent) {
    return giveUp(ctx, job, stuckReason(job, spent, { refused, round }), round);
  }
  data.retryAt = deps.clock.now() + 15000 * 2 ** (failures - 1);
  return save(ctx, round ? reviewStage(data) : 'triage');
}

/** @param {Context} ctx - Loop out of retries
 * @param {Job} job - Last attempt
 * @param {string} reason - Why it stops
 * @param {Round} [round] - Absent for triage
 * @returns {Promise<void>} Settles once a rule continued it or it is stuck */
async function giveUp(ctx, job, reason, round) {
  await retireParked(ctx, job);
  delete ctx.data.triageId;
  if (round) {
    const continued = await standingEscalation(ctx);
    if (continued) {
      return;
    }
    noteFailure(ctx, job);
  }
  return save(ctx, 'stuck', reason);
}

/** @param {Job} job - Failed attempt
 * @param {Round|undefined} round - Absent for triage
 * @param {ReturnType<typeof reportProblem>} problem - What is wrong with the report
 * @returns {string|undefined} Why no other attempt may follow */
function finalFailure(job, round, problem) {
  if (problem === 'incomplete') {
    return round ? refusedReason(round) : failureReason(job);
  }
  return job.error?.startsWith('Review format correction changed')
    ? job.error
    : undefined;
}

/** @param {Context} ctx - Loop out of retries
 * @param {Job} job - Last attempt */
function noteFailure({ data, deps, project }, job) {
  data.failureAt = job.finishedAt ?? deps.clock.now();
  data.failureVersion = VERSION;
  data.failureSetup = setupOf(project);
}

/** @param {Round} round - Attempt with a refused report
 * @param {string} [after] - What the retries used up
 * @returns {string} Why the series stopped, in words that offer a fresh review */
const refusedReason = (round, after = '') =>
  `Review report refused${after}. ${round.reviewFailure} Request a fresh review, preferably with another model.`;

/** @param {Job} job - Last failed attempt
 * @param {string} spent - What the retries used up
 * @param {{refused:boolean,round?:Round}} attempt - Policy refusal and round
 * @returns {string} Why the series stopped */
function stuckReason(job, spent, { refused, round }) {
  if (round && job.state === 'succeeded' && !refused) {
    return refusedReason(round, ` after ${spent}`);
  }
  const stage = round ? 'Review infrastructure' : 'Independent triage';
  const reason = refused
    ? 'Provider declined the review under its policy.'
    : failureReason(job);
  return `${stage} failed after ${spent}. ${reason}`;
}

/** A job that lost its nodes ran often enough: a new one would get free retries
 * of its own.
 * @param {Job} job - Failed attempt
 * @param {number} failures - How many failed in a row
 * @returns {string|undefined} What it used up, or nothing while a new job may follow */
function spentRetries(job, failures) {
  const losses = job.metadata.lostOn?.length;
  if (losses >= MAX_CONNECTION_REQUEUES) {
    return `${losses} lost connections`;
  }
  if (job.metadata.refusalRetryOf) {
    return 'one retry with another model';
  }
  return failures >= 3 ? 'two retries' : undefined;
}

/** Let an owner-authorized rule continue after the retries ran out.
 * @param {Context} ctx - Locked work
 * @returns {Promise<boolean>} Whether the series was escalated */
async function standingEscalation(ctx) {
  const { data, deps, work } = ctx;
  const reason =
    standingReasons[
      (data.contractFailures ?? 0) >= 2
        ? 'structured-invalid'
        : 'reviewer-failed'
    ];
  const rule = await matchingRule(
    deps,
    reason,
    work.projectId,
    data.history.length
  );
  if (rule) {
    await escalate(ctx, reason);
  }
  return Boolean(rule);
}

/** @param {Job} job - Failed attempt
 * @returns {string} Why the attempt did not count.
 */
function failureReason(job) {
  if (job.state !== 'succeeded') {
    return job.error ?? `Reviewer job state is ${job.state}.`;
  }
  return job.error ?? 'Invalid review output.';
}

/** A reviewer that declined, or left the inspection incomplete, is not asked
 * again. A provider policy refusal has its own retry.
 * @param {Context} ctx - Locked series
 * @param {Job} job - Failed attempt
 * @param {{refused:boolean,round?:Round,report?:string}} attempt - Provider policy refusal, the round (absent for triage) and the full reply
 * @returns {ReturnType<typeof reportProblem>} Why the same reviewer cannot retry
 */
function inspectionProblem({ work }, job, { refused, round, report = '' }) {
  if (job.state === 'succeeded' && !refused) {
    const { commit } = work.metadata;
    return reportProblem(report, commit, job.metadata.reviewFiles, !round);
  }
}

/** @param {Job} job - Failed attempt
 * @param {Round} round - Its round
 * @param {boolean} refused - Provider policy refusal
 * @returns {string|undefined} What the history says about it */
function attemptFailure(job, round, refused) {
  if (refused) {
    return 'Provider declined the review under its policy.';
  }
  return job.state === 'succeeded' ? round.reviewFailure : failureReason(job);
}

/** Count a failed attempt without spending a review round.
 * @param {Context['data']} data - Review series
 * @param {Job} job - Failed job
 * @param {{refused:boolean,declined:boolean,round?:Round}} attempt - Provider policy refusal, whether the reviewer declined, and the round, absent for triage
 * @returns {number} Consecutive failures
 */
function recordFailure(data, job, { refused, declined, round }) {
  const key = round ? 'failures' : 'triageFailures';
  const failures = (data[key] ?? 0) + 1;
  data[key] = failures;
  if (!round) {
    const previous = data.history.at(-1);
    if (declined && previous) {
      (previous.declinedTriage ??= []).push(job.provider);
    }
    return failures;
  }
  const finished = job.state === 'succeeded';
  data.history.push({
    reviewId: job.id,
    refused: finished && !refused,
    ...(finished && { declined: declined || refused }),
    provider: round.provider,
    model: round.model ?? job.model,
    workId: round.workId,
    head: round.head,
    finishedAt: round.finishedAt,
    verdict: 'review failed',
    reviewedSha: null,
    reviewFailure: attemptFailure(job, round, refused),
    blockers: [],
    minors: [],
  });
  if (!refused && finished) {
    data.contractFailures = (data.contractFailures ?? 0) + 1;
  }
  return failures;
}

/** @param {Context['project']} project - Reviewed project
 * @returns {string} The setup a review runs, to tell when somebody changed it */
const setupOf = ({ setupCommand, reviewInstall }) =>
  hash('sha256', JSON.stringify([setupCommand, reviewInstall]), 'hex');

/** A review that never ran gets one more attempt once the daemon or the setup
 * it failed on has changed. A newer manual review keeps the decision.
 * @param {Context} ctx - Locked loop, stuck and neither landed nor replaced
 * @returns {Promise<void>} Settles once the review is queued, or left alone */
export async function recoverReview(ctx) {
  const { data, deps, work } = ctx;
  const last = data.history.at(-1);
  if (
    data.recoveryTried ||
    !data.reason?.startsWith('Review infrastructure failed after ') ||
    last?.verdict !== 'review failed' ||
    last.workId !== work.id ||
    last.head !== work.metadata.commit ||
    work.state !== 'succeeded' ||
    data.dismissed ||
    (data.failureVersion === VERSION &&
      data.failureSetup === setupOf(ctx.project))
  ) {
    return;
  }
  const latest = await latestPinnedReview(deps, work);
  if (latest?.id !== last.reviewId || latest.metadata.parkReason === 'held') {
    return;
  }
  await endAlerts(
    deps,
    { kind: 'review.autopilot', jobId: ctx.root.id, status: 'stuck' },
    'Retrying after a setup or version change'
  );
  data.recoveryTried = true;
  delete data.reason;
  await requestReview(ctx, true);
}
