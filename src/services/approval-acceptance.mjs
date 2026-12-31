import { assertAnswersSome } from './approval-decision.mjs';
import { get } from './approval-read.mjs';
import { assertMayDecide, withCurrentRights } from './approval-rights.mjs';
import { pendingReview, probeSource } from './review/owner-choices.mjs';
import { needsSourceProbe } from './review/owner.mjs';

/** @import { SourceObservation } from './review/owner-choices.mjs' */
/** @import { Approval, ApprovalDecision, ApprovalsDeps } from './types.d.ts' */

/**
 * Reads the reviewed branch from its remote for a decision that accepts its
 * findings. Call it before the transaction, which must not wait for a remote.
 * It checks the rights first, so nobody else learns of the approval or causes
 * the read.
 *
 * @param {ApprovalsDeps} deps - The approvals and review transport
 * @param {string} ref - The ref (any case) or id
 * @param {ApprovalDecision} given - The decision and who took it
 * @returns {Promise<SourceObservation | undefined>} What the remote has, none
 * for another decision or an approval that can no longer be decided
 */
export const probeReviewed = async (deps, ref, given) => {
  if (!needsSourceProbe(given)) {
    return undefined;
  }

  const decision = await withCurrentRights(deps, given);
  assertAnswersSome(decision, 'decide');

  const request = await get(deps, ref);
  await assertMayDecide(deps, request, decision);

  if (
    request.kind !== 'approval' ||
    request.state !== 'pending' ||
    request.expiresAt <= deps.clock.now()
  ) {
    return undefined;
  }

  const current = await pendingReview(deps, request);
  return probeSource(current);
};
