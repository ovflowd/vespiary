import { can } from '#access/index.mjs';
import { DAY_MS } from '#core/constants.mjs';
import { conflict } from '#core/errors.mjs';

/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Job,Approval} from '#services/types.d.ts' */

/** Verify the decision again before each queue operation, including the push.
 * @param {ModuleContext} ctx - Daemon
 * @param {Job} root - Approved series
 * @param {Job} job - Published work
 * @param {Job} review - Latest review
 * @returns {Promise<boolean>} Whether this exact attempt has owner approval */
export async function acceptedFindings(ctx, root, job, review) {
  const pilot = root.autopilot;
  if (!pilot?.ownerDecision) {
    return false;
  }
  const decision = await ctx.services.approvals.get(pilot.ownerDecision);

  if (
    decision.id !== pilot.ownerDecision ||
    !passkeyAcceptance(decision, root.id)
  ) {
    throw conflict('Cannot verify owner acceptance. Request a fresh review.');
  }
  assertSameReview(decision, root, job, review);
  const person = await ctx.services.people.get(decision.deciderPersonId, {
    idOnly: true,
  });
  if (!can(person, 'instance.owner')) {
    throw conflict(
      'The person who accepted the findings is no longer an owner. Request a fresh review.'
    );
  }
  return true;
}

/** Match the recorded decision to its review series.
 * @param {Approval} decision - Recorded approval
 * @param {string} root - Review series ID
 * @returns {boolean} Whether it accepts the findings */
export function findingsAcceptance(decision, root) {
  return (
    decision.kind === 'approval' &&
    decision.requestedBy === 'review-autopilot' &&
    decision.jobId === root &&
    decision.state === 'approved' &&
    decision.detail.choice === 'land'
  );
}

/** Require explicit evidence because old web decisions include a person ID
 * even when a fresh passkey was never checked.
 * @param {Approval} decision - Recorded approval
 * @param {string} root - Review series ID
 * @returns {decision is Approval & {deciderPersonId:string}} Whether it records owner passkey evidence */
export function passkeyAcceptance(decision, root) {
  return (
    findingsAcceptance(decision, root) &&
    decision.decidedVia === 'web' &&
    Boolean(decision.deciderPersonId) &&
    decision.detail.ownerPasskeyVerified === true
  );
}

/** @param {Approval} decision - Authenticated acceptance
 * @param {Job} root - Review series
 * @param {Job} job - Published work
 * @param {Job} review - Latest attempt */
function assertSameReview(decision, root, job, review) {
  const round = root.autopilot?.history?.at(-1);
  const m = job.metadata;
  if (
    decision.detail.head !== m.commit ||
    decision.detail.workId !== job.id ||
    decision.detail.reviewId !== review.id ||
    round?.reviewId !== review.id ||
    round.workId !== job.id ||
    round.reviewedSha !== m.commit ||
    round.verdict !== review.metadata.verdict ||
    (typeof round.finishedAt === 'number' &&
      round.finishedAt !== review.finishedAt)
  ) {
    throw conflict('Cannot verify owner acceptance. Request a fresh review.');
  }
}

/** @param {Job} review - Latest attempt
 * @param {Job['metadata']} m - Work evidence
 * @param {boolean} accepted - An owner accepted this exact review
 * @returns {boolean}
 * True only when the successful review accepts this published commit.
 */
export function approves(review, m, accepted) {
  const pin = review.metadata.reviewCommit;
  const legacy =
    pin === undefined &&
    /^APPROVED(?:\r?\n|$)/.test(review.resultSummary ?? '');

  return (
    (legacy || pin === m.commit) &&
    review.state === 'succeeded' &&
    review.metadata.baseCommit === m.commit &&
    review.metadata.mergeSource === m.mergeSource &&
    review.metadata.reviewedSha === m.commit &&
    ((review.metadata.verdict === 'APPROVED' &&
      review.metadata.reviewBlocked !== true) ||
      (accepted &&
        pin === m.commit &&
        review.metadata.verdict === 'CHANGES REQUESTED'))
  );
}

/** @param {number} now - Current time
 * @param {number} reviewedAt - Review completion time
 * @param {number} staleDays - Maximum age in days
 * @returns {boolean} Whether the reviewed work is too old for the queue */
export const reviewExpired = (now, reviewedAt, staleDays) =>
  now - reviewedAt > staleDays * DAY_MS;
