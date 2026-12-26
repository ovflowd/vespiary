import { can } from '#access/index.mjs';
import { forbidden } from '#core/errors.mjs';

/** @import { Approval, ApprovalDecision } from './types.d.ts' */

/** @param {Approval} approval - Stored request
 * @param {ApprovalDecision} decision - Authenticated decision */
export function assertLandDecision(approval, decision) {
  if (
    approval.kind === 'land' &&
    decision.approve &&
    (decision.via !== 'merge-queue' ||
      !can(decision, 'decision.authorize') ||
      (decision.by === approval.requestedBy && !decision.landingChecked))
  ) {
    throw forbidden('Land approval is unavailable');
  }
}
