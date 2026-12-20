import { parseTriage } from '#src/review/triage.mjs';

import { inheritContext } from '../queue/continuation.mjs';
import {
  canShipAfterTriage,
  independentReviewer,
  reviewerEvidence,
} from './convergence.mjs';
import { resultText } from './decision.mjs';
import { queueFix } from './dispatch.mjs';
import { fileFollowups } from './followups.mjs';
import {
  approve,
  escalate,
  requestTriage,
  reviewForDecision,
} from './owner.mjs';
import { retireParked, save } from './state.mjs';

/** @import {Context} from './autopilot.mjs' */
/** @import {Job} from '../types.d.ts' */

/** @param {Context} ctx - Locked release decision
 * @param {Job} job - Independent reviewer */
export async function finishTriage(ctx, job) {
  if (!triageComplete(job)) {
    return;
  }
  const { data, deps, policy } = ctx;
  const round = data.history.at(-1);
  if (!round?.findings) {
    return save(ctx, 'stuck', 'Triage has no structured findings.');
  }
  const answers = await readTriage(ctx, job, round);
  round.triage = {
    jobId: job.id,
    ...reviewerEvidence(job),
    answers,
  };
  await inheritContext(deps, ctx.root.id, new Set([job.id]));
  if (!answers && ['failed', 'parked'].includes(job.state)) {
    return retryTriage(ctx, job);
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
 * @param {import('./prompts.mjs').Round} round - Review being validated */
async function shipAfterTriage(ctx, job, round) {
  const { data, policy } = ctx;
  if (policy.convergence === 'converge' && policy.autoShipWhenTriaged) {
    const review = await reviewForDecision(ctx, round);
    if (review) {
      data.triagedBy = job.id;
      data.reason = 'Automatically approved after independent release triage.';
      await fileFollowups(ctx, round, true);
      return approve(ctx, review);
    }
  }
  return escalate(
    ctx,
    'Independent triage recommends landing with follow-ups.'
  );
}

/** @param {Job} job - Triage attempt */
function triageComplete(job) {
  return (
    ['succeeded', 'failed', 'cancelled'].includes(job.state) ||
    (job.state === 'parked' &&
      ['attempts', 'target'].includes(String(job.metadata.parkReason)))
  );
}

/** @param {Context} ctx - Locked decision
 * @param {Job} job - Triage attempt
 * @param {import('./prompts.mjs').Round} round - Findings being triaged */
async function readTriage(ctx, job, round) {
  const { work } = ctx;
  if (
    job.state !== 'succeeded' ||
    !independentReviewer(round, reviewerEvidence(job)) ||
    job.metadata.baseCommit !== work.metadata.commit ||
    job.metadata.reviewCommit !== work.metadata.commit ||
    job.metadata.mergeSource !== work.metadata.mergeSource
  ) {
    return;
  }
  const report = await resultText(ctx, job);
  const ids = (round.findings ?? [])
    .filter(item => item.blocks)
    .map(item => item.id);
  return parseTriage(report, work.metadata.commit, ids);
}

/** @param {Context} ctx - Locked work
 * @param {Job} job - Failed triage attempt */
async function retryTriage(ctx, job) {
  const { data, deps } = ctx;
  const failures = data.triageFailures ?? 0;
  if (failures >= 2 && !data.retryAt) {
    await retireParked(ctx, job);
    delete data.triageId;
    return save(
      ctx,
      'stuck',
      `Independent triage failed after two retries. ${job.error ?? job.id}`
    );
  }
  if (!data.retryAt) {
    data.triageFailures = failures + 1;
    data.retryAt = deps.clock.now() + 15000 * 2 ** failures;
    return save(ctx, 'triage', 'Independent triage failed. Retry scheduled.');
  }
  await retireParked(ctx, job);
  delete data.retryAt;
  return requestTriage(ctx);
}
