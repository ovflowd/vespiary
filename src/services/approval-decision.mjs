import { can } from '#access/index.mjs';
import { forbidden, invalid } from '#core/errors.mjs';

import {
  ISSUE_WRITE_KIND,
  OWNER_APPROVAL_KINDS,
  SYSTEM_UPDATE_KIND,
} from './constants.mjs';
import { isDecision } from './decision-input.mjs';
import { decisionDetail } from './decisions.mjs';
import { peopleBehind } from './tokens.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { Approval, ApprovalDecision, ServiceDeps } from './types.d.ts' */

/** What a review files when it is stuck, or out of rounds. */
const REVIEW_KINDS = ['approval', 'review-cap'];

/**
 * Whether an approval's kind leaves it to owners, whoever else may approve in
 * its project.
 *
 * @param {Pick<Approval, 'kind'>} approval - The approval
 * @returns {boolean} True when only an owner may decide it
 */
export const isForOwners = ({ kind }) =>
  [...OWNER_APPROVAL_KINDS, ...REVIEW_KINDS, ISSUE_WRITE_KIND].includes(kind);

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
      'To approve your own upgrade, use your passkey after requesting it and confirm its reference.'
    );
  }
  if (selfDecision && !ownUpgrade && !answersOwn(approval, decision)) {
    throw forbidden('requesters cannot decide their own approvals');
  }

  return selfDecision;
};

/**
 * Refuses the answer of a person's token to what that person asked for, or
 * another of their programs did: two of them could agree with each other. In
 * person they may answer their programs. Once the token that asked is gone,
 * nobody knows whose it was, so only somebody in person may answer.
 *
 * @param {ServiceDeps} deps - The store, inside the transaction
 * @param {Row} row - The approval, with who asked
 * @param {ApprovalDecision} decision - Who answers
 * @returns {Promise<void>}
 */
export const assertNotOwnProgram = async (deps, row, decision) => {
  const { personId, tokenId } = decision;

  if (!tokenId || !personId) {
    return;
  }

  for (const asker of [row.requester_id, row.escalated_by]) {
    const people = await peopleBehind(deps, asker);

    if (!people) {
      throw forbidden(
        'the token that asked for this is gone: answer in person, on the dashboard or in chat'
      );
    }

    if (asker === personId) {
      throw forbidden(
        'you asked for this yourself, so no program of yours may answer it'
      );
    }

    if (people.includes(personId)) {
      throw forbidden(
        'another of your programs asked for this: answer in person, on the dashboard or in chat'
      );
    }
  }
};

/** @param {Approval} approval - Pending action
 * @param {ApprovalDecision} decision - Authenticated choice */
function checkReviewDecision(approval, decision) {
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
 * that they may.
 * @param {Approval} approval - Pending approval
 * @param {ApprovalDecision} decision - Authenticated response
 * @returns {boolean} Whether they settle their own landing
 */
function settlesOwnLanding(approval, decision) {
  if (decision.landingChecked !== true) {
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
