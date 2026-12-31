import { parseTriage, questions } from '#src/review/triage.mjs';

import { inheritContext } from '../queue/continuation.mjs';
import { partialFixReview } from './children.mjs';
import {
  blocksTriageAcceptance,
  canShipAfterTriage,
  independentReviewer,
  persistReview,
  reviewerEvidence,
} from './convergence.mjs';
import { afterReview, refreshReview, resultText } from './decision.mjs';
import { declinedProviders, queueFix } from './dispatch.mjs';
import { fileSettled } from './followup-filing.mjs';
import { reviewForDecision } from './owner-choices.mjs';
import { approve, escalate } from './owner.mjs';
import { failedReview } from './retry.mjs';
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
  if (round.findings.some(item => item.rule === 'inconclusive')) {
    await retireParked(ctx, job);
    return resolveOpinion(ctx, job, round);
  }
  if (!answers && job.state !== 'cancelled') {
    return failedReview(ctx, job, undefined, report);
  }
  delete data.triageId;
  delete data.triageFailures;
  if (canShipAfterTriage(round, data.history, ctx.root.metadata.baseCommit)) {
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
  const items = questions(round);
  const answers = parseTriage(
    report,
    work.metadata.commit,
    items.map(item => item.id),
    job.metadata.reviewFiles
  );
  const opinion = items.some(item => item.rule === 'inconclusive');
  if (answers?.every(item => 'outcome' in item === opinion)) {
    return answers;
  }
}

const rules = {
  fixed: 'already-fixed',
  'base-existing': 'predates-change',
  'accepted-with-follow-up': 'independent-follow-up',
  upheld: 'independent-blocker',
};

/** @param {Context} ctx - Locked series
 * @param {Job} job - Independent reviewer
 * @param {Round} round - Provisional decision
 * @returns {Promise<void>} Reapply the normal gate to the resolved findings */
async function resolveOpinion(ctx, job, round) {
  const { data } = ctx;
  const answers = round.triage?.answers;
  delete data.triageId;
  delete data.triageFailures;
  const review = await reviewForDecision(ctx, round);
  if (
    !answers ||
    !review ||
    !round.model ||
    !round.triage?.model ||
    round.model === round.triage.model
  ) {
    return escalate(
      ctx,
      'The independent model could not settle the reproduction evidence. Review the uncertain findings or request another read-only review when automatic fixes are disabled.'
    );
  }
  const resolved = questions(round);
  for (const item of resolved) {
    const answer = answers.find(entry => entry.id === item.id);
    if (answer && 'outcome' in answer) {
      item.rule = rules[answer.outcome];
      item.blocks =
        answer.outcome === 'upheld' ||
        answer.outcome === 'accepted-with-follow-up';
      item.severity = answer.severity;
      item.reachable = answer.reachable;
      if (
        item.rule === 'independent-follow-up' &&
        blocksTriageAcceptance(item, answer, round, {
          history: data.history,
          base: ctx.root.metadata.baseCommit,
        })
      ) {
        item.rule = 'independent-blocker';
      }
    }
  }
  await persistReview(ctx, review, round);
  await fileSettled(ctx, round, resolved);
  if (canShipAfterTriage(round, data.history, ctx.root.metadata.baseCommit)) {
    return shipAfterTriage(ctx, job, round);
  }
  return afterReview(ctx, review, round);
}
