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
  const confirmedUpgrade =
    approval.kind === SYSTEM_UPDATE_KIND &&
    decision.via === 'web' &&
    decision.passkeyConfirmed &&
    decision.roles.includes('owner') &&
    decision.principal &&
    requesterId === decision.principal;
  if (selfDecision && !confirmedUpgrade) {
    throw forbidden('requesters cannot decide their own approvals');
  }

  return selfDecision;
};
