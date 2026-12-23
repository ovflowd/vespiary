import { can } from '#access/index.mjs';
import { forbidden } from '#core/errors.mjs';
/** @param {import('./types.d.ts').Approval} approval - Stored request
 * @param {import('./types.d.ts').ApprovalDecision} decision - Authenticated decision */
export function assertLandDecision(approval, decision) {
  if (
    approval.kind === 'land' &&
    decision.approve &&
    (decision.via !== 'merge-queue' ||
      !can(decision, 'decision.authorize') ||
      (decision.by === approval.requestedBy && !decision.onlyApprover))
  ) {
    throw forbidden('Land approval is unavailable');
  }
}
