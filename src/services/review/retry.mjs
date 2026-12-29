import { MAX_CONNECTION_REQUEUES } from '../constants.mjs';
import { matchingRule, standingReasons } from '../standing-approvals.mjs';
import { reviewStage } from './dispatch.mjs';
import { escalate, requestReview, requestTriage } from './owner.mjs';
import { retireParked, save } from './state.mjs';

/** @import { Round } from './prompts.mjs' */
/** @import {Context} from './autopilot.mjs' */
/** @import {Job} from '../types.d.ts' */

/** Retry failed jobs and refused reports independently of the review round budget.
 * @param {Context} ctx - Locked work
 * @param {Job} job - Failed review
 * @param {Round} [round] - Ordinary or tie-break attempt, absent for triage
 * @returns {Promise<void>} Settles once the retry or the stuck state is stored.
 */
export async function failedReview(ctx, job, round) {
  const { data, deps } = ctx;
  if (data.retryAt) {
    delete data.retryAt;
    await retireParked(ctx, job);
    return round ? requestReview(ctx, true) : requestTriage(ctx);
  }
  const key = round ? 'failures' : 'triageFailures';
  const failures = (data[key] ?? 0) + 1;
  data[key] = failures;
  if (round) {
    recordFailure(data, job, round);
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
    if (round && job.state === 'succeeded') {
      return save(
        ctx,
        'stuck',
        `Review report refused after ${spent}. ${round.reviewFailure} Request a fresh review, preferably with another model.`
      );
    }
    const stage = round ? 'Review infrastructure' : 'Independent triage';
    return save(
      ctx,
      'stuck',
      `${stage} failed after ${spent}. ${failureReason(job)}`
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
 * @returns {string} Why the attempt did not count.
 */
function failureReason(job) {
  if (job.state !== 'succeeded') {
    return job.error ?? `Reviewer job state is ${job.state}.`;
  }
  return job.error ?? 'Invalid review output.';
}

/** @param {Context['data']} data - Review series
 * @param {Job} job - Completed attempt
 * @param {Round} round - Invalid verdict */
function recordFailure(data, job, round) {
  data.history.push({
    reviewId: job.id,
    refused: job.state === 'succeeded',
    provider: round.provider,
    model: round.model ?? job.model,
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
}
