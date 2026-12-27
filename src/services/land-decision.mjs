import { can, projectResource } from '#access/index.mjs';
import { forbidden } from '#core/errors.mjs';

/** @import { Approval, ApprovalDecision } from './types.d.ts' */

/** @param {Approval} approval - Stored request
 * @param {ApprovalDecision} decision - Authenticated decision
 * @param {{id:string,name:string}|null} project - Where it would land */
export function assertLandDecision(approval, decision, project) {
  if (
    approval.kind === 'land' &&
    decision.approve &&
    (decision.via !== 'merge-queue' ||
      !can(decision, 'decision.authorize', projectResource(project)) ||
      (decision.by === approval.requestedBy && !decision.landingChecked))
  ) {
    throw forbidden('Land approval is unavailable');
  }
}
