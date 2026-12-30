import { isVespiaryError } from '#core/errors.mjs';
import { landingWork } from '#git/queue/landing-decision.mjs';
import { isDecision } from '#services/decision-input.mjs';
import { decisionDetail } from '#services/decisions.mjs';

import { landingView } from './landing-view.mjs';

/** @import {Approval} from '#services/types.d.ts' */
/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Auth} from '../types.d.ts' */
/** @import {Viewed} from './landing-view.mjs' */

const GONE =
  'This work changed or landed, so there is nothing to approve. The request closes on its own.';

/** @param {ModuleContext} ctx - Daemon
 * @param {Auth} auth - Caller
 * @param {Approval} approval - Visible approval
 * @param {boolean} [live] - Verify review branches on a single request
 * @returns {Promise<Approval & Viewed>} The approval, with the reason if this caller cannot land its work */
export const viewLanding = async (ctx, auth, approval, live = true) => {
  if (approval.kind === 'approval' && approval.state === 'pending') {
    return ctx.services.approvals.reviewOffer(approval, live);
  }
  if (
    approval.state !== 'pending' ||
    !isDecision(approval) ||
    !decisionDetail(approval).landing
  ) {
    return approval;
  }
  try {
    const work = await landingWork(ctx, approval);
    if (!work) {
      return { ...approval, landingDenied: GONE };
    }
    const view = await landingView(ctx, auth, work.lane, work.entry);
    return { ...approval, ...view };
  } catch (error) {
    // The list must open even if the project has broken settings.
    if (!isVespiaryError(error)) {
      throw error;
    }
    return approval;
  }
};
