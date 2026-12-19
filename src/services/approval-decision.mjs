import { forbidden } from '#core/errors.mjs';

import { SYSTEM_UPDATE_KIND } from './constants.mjs';

/** @import { Approval, ApprovalDecision } from './types.d.ts' */

/**
 * Checks the requester ban and flags the one exception for the audit log.
 *
 * @param {Approval} approval - The pending approval
 * @param {unknown} requesterId - Stored principal, absent on legacy rows
 * @param {ApprovalDecision} decision - Who is deciding and how
 * @returns {boolean} Whether the requester is deciding
 */
export const checkSelfDecision = (approval, requesterId, decision) => {
  const selfDecision = requesterId
    ? requesterId === (decision.principal ?? decision.by)
    : approval.requestedBy === decision.by;
  const ownUpgrade =
    decision.approve &&
    approval.kind === SYSTEM_UPDATE_KIND &&
    decision.via === 'web' &&
    decision.roles.includes('owner') &&
    decision.principal &&
    requesterId === decision.principal;
  if (selfDecision && ownUpgrade && !decision.passkeyConfirmed) {
    throw forbidden(
      'Sign in again with a passkey after requesting the upgrade and confirm its reference within five minutes.'
    );
  }
  if (selfDecision && !ownUpgrade) {
    throw forbidden('requesters cannot decide their own approvals');
  }

  return selfDecision;
};
