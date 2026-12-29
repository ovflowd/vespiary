import { reportProblem } from '#src/review/contract.mjs';

import { MAX_CONNECTION_REQUEUES } from '../constants.mjs';
import { matchingRule, standingReasons } from '../standing-approvals.mjs';
import { reviewStage } from './dispatch.mjs';
import { escalate, requestReview, requestTriage } from './owner.mjs';
import { retireParked, save } from './state.mjs';

/** @import { Round } from './prompts.mjs' */
/** @import {Context} from './autopilot.mjs' */
/** @import {Job} from '../types.d.ts' */

/** Retry infrastructure failures independently of the review round budget.
 * @param {Context} ctx - Locked work
 * @param {Job} job - Failed review
 * @param {Round} [round] - Ordinary or tie-break attempt, absent for triage
 * @param {string} [triage] - Independent report
 * @returns {Promise<void>} Settles once the retry or the stuck state is stored.
 */
export async function failedReview(ctx, job, round, triage) {
  const { data, deps } = ctx;
  if (data.retryAt) {
    delete data.retryAt;
    await retireParked(ctx, job);
    return round ? requestReview(ctx, true) : requestTriage(ctx);
  }
  const key = round ? 'failures' : 'triageFailures';
  const failures = (data[key] ?? 0) + 1;
  data[key] = failures;
  const incomplete = recordFailure(ctx, job, round, triage);
  if (job.error?.startsWith('Review format correction changed') || incomplete) {
    delete data.triageId;
    return save(ctx, 'stuck', failureReason(job, round));
  }
  const spent = spentRetries(job, failures);
  if (spent) {
    await retireParked(ctx, job);
    delete data.triageId;
    if (round) {
      const continued = await standingEscalation(ctx);
      if (continued) {
        return;
      }
    }
    const stage = round ? 'Review infrastructure' : 'Independent triage';
    return save(
      ctx,
      'stuck',
      `${stage} failed after ${spent}. ${failureReason(job, round)}`
    );
  }
  data.retryAt = deps.clock.now() + 15000 * 2 ** (failures - 1);
  return save(ctx, round ? reviewStage(data) : 'triage');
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
 * @param {Round} [round] - Reviewer evidence
 * @returns {string} Why the attempt did not count.
 */
function failureReason(job, round) {
  if (job.state !== 'succeeded') {
    return job.error ?? `Reviewer job state is ${job.state}.`;
  }
  return round?.reviewFailure
    ? `Invalid review output. ${round.reviewFailure}`
    : (job.error ?? 'Invalid review output.');
}

/** @param {Context} ctx - Locked series
 * @param {Job} job - Failed attempt
 * @param {Round|undefined} round - Ordinary review
 * @param {string|undefined} triage - Independent report
 * @returns {boolean} Whether the inspection is incomplete */
function recordFailure({ data, work }, job, round, triage) {
  const problem =
    job.state === 'succeeded' &&
    reportProblem(
      round?.report ?? triage ?? '',
      work.metadata.commit,
      job.metadata.reviewFiles,
      !round
    );
  const refused = problem === 'declined';
  if (round) {
    data.history.push({
      ...(job.state === 'succeeded' && {
        refused,
        provider: round.provider,
        model: round.model,
      }),
      reviewId: job.id,
      workId: round.workId,
      head: round.head,
      finishedAt: round.finishedAt,
      verdict: 'review failed',
      reviewedSha: null,
      reviewFailure:
        job.state === 'succeeded' ? round.reviewFailure : failureReason(job),
      blockers: [],
      minors: [],
    });
    if (job.state === 'succeeded') {
      data.contractFailures = (data.contractFailures ?? 0) + 1;
    }
  } else if (refused) {
    const previous = data.history.at(-1);
    if (previous) {
      (previous.declinedTriage ??= []).push(job.provider);
    }
  }
  return problem === 'incomplete';
}
