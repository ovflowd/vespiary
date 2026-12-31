import { DAY_MS } from '#core/constants.mjs';
import { conflict } from '#core/errors.mjs';
import { mayDecide } from '#services/approval-decision.mjs';

/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Job,Approval} from '#services/types.d.ts' */

/** Verify the decision again before each queue operation, including the push.
 * @param {ModuleContext} ctx - Daemon
 * @param {Job} root - Approved series
 * @param {Job} job - Published work
 * @param {Job} review - Latest review
 * @returns {Promise<boolean>} Whether somebody who still may accepted this exact attempt */
export async function acceptedFindings(ctx, root, job, review) {
  const pilot = root.autopilot;
  if (!pilot?.ownerDecision) {
    return false;
  }
  const decision = await ctx.services.approvals.get(pilot.ownerDecision);

  if (
    decision.id !== pilot.ownerDecision ||
    !acceptanceRecorded(decision, root.id)
  ) {
    throw conflict('Cannot verify owner acceptance. Request a fresh review.');
  }
  assertSameReview(decision, root, job, review);
  await assertNotRevoked(ctx, decision);
  const person = await ctx.services.people.get(decision.deciderPersonId, {
    idOnly: true,
  });
  const scope = await ctx.services.approvals.scopeOf(decision);
  if (!mayDecide(person, decision, scope)) {
    throw conflict(
      'The person who accepted the findings may no longer do so in this project. Request a fresh review.'
    );
  }
  return true;
}

/** @param {ModuleContext} ctx - Daemon
 * @param {Approval} decision - Recorded acceptance */
async function assertNotRevoked(ctx, decision) {
  if (decision.answered?.how !== 'token') {
    return;
  }
  const revoked = await ctx.services.approvals.tokenRevoked(decision);
  if (revoked) {
    throw conflict(
      'The token that accepted the findings was revoked or is gone. Request a fresh review.'
    );
  }
}

/** A dashboard session alone is not a fresh passkey, and a token must have
 * named the request. An answer of an older version has no record of its way.
 * @param {Approval} decision - Approved request
 * @returns {boolean} Whether it was answered as a person */
const inPerson = ({ answered, decidedVia, detail }) => {
  if (answered?.how === 'token') {
    return detail.namedRef === true;
  }
  const passkey = answered ? answered.how === 'passkey' : decidedVia === 'web';
  return passkey && detail.passkeyConfirmed === true;
};

/** @param {Approval} decision - Recorded approval
 * @param {string} root - Review series ID
 * @returns {decision is Approval & {deciderPersonId:string}} Whether it records a person's acceptance */
export function acceptanceRecorded(decision, root) {
  return (
    decision.kind === 'approval' &&
    decision.requestedBy === 'review-autopilot' &&
    decision.jobId === root &&
    decision.state === 'approved' &&
    inPerson(decision) &&
    Boolean(decision.deciderPersonId) &&
    decision.detail.choice === 'land'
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
 * @param {boolean} accepted - Somebody accepted the findings of this exact review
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
