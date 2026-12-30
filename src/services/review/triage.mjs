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
import { approve, escalate, goOn } from './owner.mjs';
import { failedReview } from './retry.mjs';
import { selfExtends } from './rounds.mjs';
import { retireParked, save } from './state.mjs';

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
  const { data, deps } = ctx;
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
  // Before a question it only adds an offer, so a failed one is not repeated.
  if (!answers && job.state !== 'cancelled' && !data.askReason) {
    return failedReview(ctx, job, undefined, report);
  }
  await retireParked(ctx, job);
  delete data.triageId;
  delete data.triageFailures;
  const asked = data.askReason;
  delete data.askReason;
  const approved = await shipAfterTriage(ctx, job, round);
  if (!approved) {
    await followTriage(ctx, round, asked);
  }
}

/** @param {Context} ctx - Locked release decision
 * @param {Job} job - Independent reviewer
 * @param {Round} round - Triaged review
 * @returns {Promise<boolean>} Whether the triage approved the work, which only a
 * project that says so allows */
async function shipAfterTriage(ctx, job, round) {
  const { data, policy } = ctx;
  if (
    !canShipAfterTriage(round) ||
    policy.convergence !== 'converge' ||
    !policy.autoShipWhenTriaged
  ) {
    return false;
  }
  const review = await reviewForDecision(ctx, round);
  if (!review) {
    return false;
  }
  data.triagedBy = job.id;
  data.reason = 'Automatically approved after independent release triage.';
  await approve(ctx, review);
  return true;
}

/** @param {Context} ctx - Locked release decision
 * @param {Round} round - Triaged review
 * @param {string} [asked] - Question that waited for this triage
 * @returns {Promise<void>} Settles once the person is asked or a fix is queued */
function followTriage(ctx, round, asked) {
  const { data, policy } = ctx;
  if (asked) {
    return escalate(ctx, asked);
  }
  // Nobody is asked about a triage while Vespiary goes on by itself.
  if (selfExtends(policy)) {
    return goOn(ctx);
  }
  if (canShipAfterTriage(round)) {
    return escalate(
      ctx,
      'Independent triage recommends accepting the findings with follow-ups.'
    );
  }
  if (!round.triage?.answers) {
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
