import { parseTriage } from '#src/review/triage.mjs';

import { inheritContext } from '../queue/continuation.mjs';
import { partialFixReview } from './children.mjs';
import {
  canShipAfterTriage,
  independentReviewer,
  reviewerEvidence,
} from './convergence.mjs';
import { refreshReview, resultText } from './decision.mjs';
import { declinedProviders, queueFix } from './dispatch.mjs';
import { reviewForDecision } from './owner-choices.mjs';
import { approve, escalate } from './owner.mjs';
import { failedReview } from './retry.mjs';
import { save } from './state.mjs';

/** @import { Round } from './prompts.mjs' */
/** @import {Context} from './autopilot.mjs' */
/** @import {Job} from '../types.d.ts' */

/** @param {Context} ctx - Locked release decision
 * @param {Job} job - Independent reviewer
 * @returns {Promise<void>} Settles once the triage decision is acted on.
 */
export async function finishTriage(ctx, job) {
  if (!triageComplete(job)) {
    return;
  }
  const { data, deps, policy } = ctx;
  const round = data.history.at(-1);
  if (!round?.findings) {
    return save(ctx, 'stuck', 'Triage has no structured findings.');
  }
  if (job.error?.startsWith('blocked: stale base')) {
    delete round.triage;
    return refreshReview(ctx, job);
  }
  const report = await resultText(ctx, job);
  const answers = readTriage(ctx, job, round, report);
  round.triage = {
    jobId: job.id,
    ...reviewerEvidence(job),
    answers,
  };
  await inheritContext(deps, ctx.root.id, new Set([job.id]));
  if (!answers && job.state !== 'cancelled') {
    return failedReview(ctx, job, undefined, report);
  }
  delete data.triageId;
  delete data.triageFailures;
  if (canShipAfterTriage(round)) {
    return shipAfterTriage(ctx, job, round);
  }
  if (!answers) {
    return escalate(
      ctx,
      'Triage did not return valid, independent release evidence.'
    );
  }
  const rounds = data.history.filter(item => item.reviewedSha).length;
  if (rounds >= (data.roundLimit ?? policy.maxRounds)) {
    return escalate(
      ctx,
      'Independent triage confirmed blockers at the round limit.'
    );
  }
  return queueFix(ctx);
}

/** @param {Context} ctx - Locked decision
 * @param {Job} job - Independent reviewer
 * @param {Round} round - Review being validated
 * @returns {Promise<void>} Settles once shipped or handed to the owner.
 */
async function shipAfterTriage(ctx, job, round) {
  const { data, policy } = ctx;
  if (policy.convergence === 'converge' && policy.autoShipWhenTriaged) {
    const review = await reviewForDecision(ctx, round);
    if (review) {
      data.triagedBy = job.id;
      data.reason = 'Automatically approved after independent release triage.';
      return approve(ctx, review);
    }
  }
  return escalate(
    ctx,
    'Independent triage recommends accepting the findings with follow-ups.'
  );
}

/**
 * @param {Job} job - Triage attempt
 * @returns {boolean} Whether the triage job will produce nothing more.
 */
function triageComplete(job) {
  return (
    ['succeeded', 'failed', 'cancelled'].includes(job.state) ||
    (job.state === 'parked' &&
      ['attempts', 'target'].includes(String(job.metadata.parkReason)))
  );
}

/** @param {Context} ctx - Locked decision
 * @param {Job} job - Triage attempt
 * @param {Round} round - Findings being triaged
 * @param {string} report - Reviewer output
 * @returns {ReturnType<typeof parseTriage>} The verdict
 * per finding; undefined if the evidence is unusable.
 */
function readTriage(ctx, job, round, report) {
  const { work } = ctx;
  if (
    job.state !== 'succeeded' ||
    declinedProviders(ctx.data).has(job.provider) ||
    partialFixReview(ctx, job) ||
    !independentReviewer(round, reviewerEvidence(job)) ||
    job.metadata.baseCommit !== work.metadata.commit ||
    job.metadata.reviewCommit !== work.metadata.commit ||
    job.metadata.mergeSource !== work.metadata.mergeSource
  ) {
    return;
  }
  const ids = (round.findings ?? [])
    .filter(item => item.blocks)
    .map(item => item.id);
  return parseTriage(
    report,
    work.metadata.commit,
    ids,
    job.metadata.reviewFiles
  );
}
