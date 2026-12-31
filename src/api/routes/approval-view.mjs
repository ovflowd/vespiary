import { hasErrorCode, isVespiaryError } from '#core/errors.mjs';
import { landingWork } from '#git/queue/landing-decision.mjs';
import { isForOwners, mayDecide } from '#services/approval-decision.mjs';
import { LACKS_CHANGE, lacksChange } from '#services/approval-input.mjs';
import { isDecision } from '#services/decision-input.mjs';
import { decisionDetail } from '#services/decisions.mjs';

import { hasAction } from '../auth/rights.mjs';
import {
  assertMayWithdraw,
  deciderOf,
  mayDismissApproval,
} from './approval-batch.mjs';
import { landingView } from './landing-view.mjs';

/** @import {Approval} from '#services/types.d.ts' */
/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Auth} from '../types.d.ts' */
/** @import {Viewed} from './landing-view.mjs' */
/**
 * @typedef {object} MayDo
 * @property {boolean} approve - Say yes; false for a decision
 * @property {boolean} deny - Say no; false for a decision
 * @property {boolean} cancel - Withdraw it
 * @property {boolean} dismiss - Close it without an answer
 * @property {string[]} options - The options of a decision they may choose
 * @property {boolean} owners - Whether only an owner may answer, whoever looks
 */

const GONE =
  'This work changed or landed, so there is nothing to approve. The request closes on its own.';

/** @param {ModuleContext} ctx - Daemon
 * @param {Auth} auth - Caller
 * @param {Approval} approval - Visible approval
 * @returns {Promise<Approval & Viewed>} The approval, with the reason if this caller cannot land its work */
export const viewLanding = async (ctx, auth, approval) => {
  if (approval.kind === 'approval' && approval.state === 'pending') {
    return ctx.services.approvals.reviewOffer(approval);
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

/**
 * @param {ModuleContext} ctx - Daemon
 * @param {Auth} auth - Caller
 * @param {Approval} approval - Pending approval
 * @returns {Promise<boolean>} Whether the route would let them withdraw it
 */
const mayWithdraw = async (ctx, auth, approval) => {
  try {
    await assertMayWithdraw(ctx, auth, approval);
  } catch (error) {
    if (!hasErrorCode(error, 'E_FORBIDDEN')) {
      throw error;
    }

    return false;
  }

  return true;
};

/**
 * Adds what this caller may do with a pending approval, so the dashboard offers
 * that and nothing else: the routes' permissions and `mayDecide`. For an edit
 * that does not show its change it says why nobody may approve it.
 *
 * @param {ModuleContext} ctx - Daemon
 * @param {Auth} auth - Caller
 * @param {Approval} approval - Visible approval
 * @returns {Promise<Approval & { may?: MayDo, approveDenied?: string }>} The
 * approval
 */
export const viewMay = async (ctx, auth, approval) => {
  if (approval.state !== 'pending') {
    return approval;
  }
  const scope = await ctx.services.approvals.scopeOf(approval);
  const decider = deciderOf(auth);
  /** @type {(permission: 'approve' | 'steer', answer: { approve?: boolean, option?: string }) => boolean} */
  const decides = (permission, answer) =>
    hasAction(auth, permission) && mayDecide(decider, approval, scope, answer);
  const decision = isDecision(approval);
  let cancel = hasAction(auth, 'manage');
  if (cancel) {
    cancel = await mayWithdraw(ctx, auth, approval);
  }
  const dismiss = await mayDismissApproval(ctx, auth, approval);
  const unshown = lacksChange(approval);
  return {
    ...approval,
    ...(unshown && { approveDenied: `${LACKS_CHANGE}.` }),
    may: {
      approve: !decision && !unshown && decides('approve', { approve: true }),
      deny: !decision && decides('approve', { approve: false }),
      cancel,
      dismiss,
      owners: isForOwners(approval),
      options: decision
        ? decisionDetail(approval)
            .options.map(({ label }) => label)
            .filter(option => decides('steer', { option }))
        : [],
    },
  };
};
