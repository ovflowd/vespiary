import { can } from '#access/index.mjs';
import { forbidden, invalid } from '#core/errors.mjs';

import { SYSTEM_UPDATE_KIND } from './constants.mjs';
import { isDecision } from './decision-input.mjs';
import { decisionDetail } from './decisions.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { Approval, ApprovalDecision } from './types.d.ts' */

/**
 * Checks the requester ban and flags the one exception for the audit log.
 *
 * @param {Approval} approval - The pending approval
 * @param {Row} row - Private principal IDs
 * @param {ApprovalDecision} decision - Who is deciding and how
 * @returns {boolean} Whether the requester is deciding
 */
export const checkSelfDecision = (approval, row, decision) => {
  checkReviewDecision(approval, decision);
  const principal = decision.principal ?? decision.by;
  const selfDecision =
    row.escalated_by === principal ||
    (row.requester_id
      ? row.requester_id === principal
      : approval.requestedBy === decision.by);
  const ownUpgrade =
    decision.approve &&
    approval.kind === SYSTEM_UPDATE_KIND &&
    decision.via === 'web' &&
    can(decision, 'instance.owner') &&
    decision.principal &&
    row.requester_id === decision.principal;
  if (selfDecision && ownUpgrade && !decision.passkeyConfirmed) {
    throw forbidden(
      'Sign in again with a passkey after requesting the upgrade and confirm its reference within five minutes.'
    );
  }
  if (selfDecision && !ownUpgrade && !answersOwn(approval, decision)) {
    throw forbidden('requesters cannot decide their own approvals');
  }

  return selfDecision;
};
/** @param {Approval} approval - Pending action
 * @param {ApprovalDecision} decision - Authenticated choice */
function checkReviewDecision(approval, decision) {
  if (
    ['approval', 'review-cap'].includes(approval.kind) &&
    !can(decision, 'instance.owner')
  ) {
    throw forbidden('Only owners can decide review escalations');
  }
  if (
    decision.reviewChoice &&
    (!decision.approve || approval.kind !== 'approval')
  ) {
    throw invalid('Review choices apply only to review loop approvals');
  }
}

/**
 * Tells whether the response only concerns the responder's own request.
 *
 * @param {Approval} approval - Pending approval
 * @param {ApprovalDecision} decision - Authenticated response
 * @returns {boolean} Whether the response is about the own request
 */
const answersOwn = (approval, decision) =>
  clarifiesRequest(approval, decision) || settlesOwnLanding(approval, decision);

/**
 * Whoever queued work decides about its landing only if the merge queue found
 * that nobody else can.
 * @param {Approval} approval - Pending approval
 * @param {ApprovalDecision} decision - Authenticated response
 * @returns {boolean} Whether they settle their own landing
 */
function settlesOwnLanding(approval, decision) {
  if (decision.onlyApprover !== true) {
    return false;
  }
  if (approval.kind === 'land') {
    return true;
  }
  if (!isDecision(approval) || !decisionDetail(approval).landing) {
    return false;
  }
  const { action } =
    decisionDetail(approval).options.find(
      option => option.label === decision.option
    ) ?? {};
  return action?.type !== 'land' || decision.passkeyConfirmed === true;
}

/**
 * Tells whether the chosen option asks for clarification with a note.
 *
 * @param {Approval} approval - Pending approval
 * @param {ApprovalDecision} decision - Authenticated response
 * @returns {boolean} Whether it asks for clarification
 */
function clarifiesRequest(approval, decision) {
  return (
    isDecision(approval) &&
    Boolean(decision.note?.trim()) &&
    decisionDetail(approval).options.some(
      option =>
        option.label === decision.option &&
        option.action?.type === 'request_clarification'
    )
  );
}
