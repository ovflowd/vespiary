import { hasErrorCode, isVespiaryError } from '#core/errors.mjs';
import { landingWork } from '#git/queue/landing-decision.mjs';
import { landingReads } from '#git/queue/landing-reads.mjs';
import { isForOwners, mayDecide } from '#services/approval-decision.mjs';
import { LACKS_CHANGE, lacksChange } from '#services/approval-input.mjs';
import { isDecision } from '#services/decision-input.mjs';
import { decisionDetail } from '#services/decisions.mjs';

import { hasAction } from '../auth/rights.mjs';
import {
  deciderOf,
  mayDismissApprovals,
  refuseWithdrawer,
} from './approval-batch.mjs';
import { landingView } from './landing-view.mjs';

/** @import {Approval} from '#services/types.d.ts' */
/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Auth} from '../types.d.ts' */
/** @import {ApprovalScope} from '#services/approval-decision.mjs' */
/** @import {Viewed} from './landing-view.mjs' */
/** @import {Entry} from '#git/queue/merge.mjs' */
/**
 * @typedef {Viewed & { changesProtected?: { path: string | null } }}
 * LandingDetails The protected file is null when that could not be checked
 */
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

/** What the queue noted about the files of waiting work. A note of another
 * head, base or candidate says nothing about this one.
 * @param {Entry} entry - Tested work
 * @returns {Pick<LandingDetails,'changesProtected'>} Nothing when the work
 * changes no protected file */
const protectedFile = ({
  head,
  reviewedBase,
  candidate,
  protectedChange: note,
}) => {
  const current = note?.head === head && note.base === reviewedBase;
  if (current && note.path) {
    return { changesProtected: { path: note.path } };
  }
  return current && note.path === '' && note.candidate === candidate
    ? {}
    : { changesProtected: { path: null } };
};

/** @param {ModuleContext} ctx - Daemon
 * @param {Auth} auth - Caller
 * @param {Approval} approval - Visible approval
 * @returns {Promise<Approval & LandingDetails>} The approval, with the reason if this caller cannot land its work and the protected file it changes */
export const viewLanding = async (ctx, auth, approval) => {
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
    return { ...approval, ...view, ...protectedFile(work.entry) };
  } catch (error) {
    // The list must open even if the project has broken settings.
    if (!isVespiaryError(error)) {
      throw error;
    }
    return approval;
  }
};

/**
 * @param {Auth} auth - Caller
 * @param {ApprovalScope['project']} project - Of a pending approval
 * @returns {boolean} Whether the route would let them withdraw it
 */
const mayWithdraw = (auth, project) => {
  if (!hasAction(auth, 'manage')) {
    return false;
  }

  try {
    refuseWithdrawer(auth, project);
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
 * @param {Auth} auth - Caller
 * @param {Approval} approval - Pending approval
 * @param {ApprovalScope} scope - Its projects
 * @param {boolean} dismiss - Whether they may dismiss it
 * @returns {Approval & { may: MayDo, approveDenied?: string }} The approval
 */
const viewMay = (auth, approval, scope, dismiss) => {
  const decider = deciderOf(auth);
  /** @type {(permission: 'approve' | 'steer', answer: { approve?: boolean, option?: string }) => boolean} */
  const decides = (permission, answer) =>
    hasAction(auth, permission) && mayDecide(decider, approval, scope, answer);
  const decision = isDecision(approval);
  const unshown = lacksChange(approval);
  return {
    ...approval,
    ...(unshown && { approveDenied: `${LACKS_CHANGE}.` }),
    may: {
      approve: !decision && !unshown && decides('approve', { approve: true }),
      deny: !decision && decides('approve', { approve: false }),
      cancel: mayWithdraw(auth, scope.project),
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

/**
 * Approvals as this caller sees them. What they need is read once for all of
 * them, so their number does not change how many queries it takes, except for
 * the requests of the review loop, which are asked about one by one. This only
 * says what to offer: whoever then answers is checked again.
 *
 * @param {ModuleContext} ctx - Daemon
 * @param {Auth} auth - Caller
 * @param {readonly Approval[]} approvals - Visible approvals
 * @returns {Promise<(Approval & LandingDetails & { may?: MayDo, approveDenied?: string })[]>}
 * The approvals, in the same order
 */
export const viewEach = async (ctx, auth, approvals) => {
  const pending = approvals.filter(({ state }) => state === 'pending');
  if (!pending.length) {
    return [...approvals];
  }
  // The Git host can take seconds to answer about a review, so ask it before
  // reading who may do what.
  const current = [];
  for (const approval of approvals) {
    let shown = approval;
    if (approval.kind === 'approval' && approval.state === 'pending') {
      shown = await ctx.services.approvals.reviewOffer(approval);
    }
    current.push(shown);
  }
  const reads = await landingReads(ctx, pending);
  const scopes = await ctx.services.approvals.scopesOf(pending);
  const dismissable = await mayDismissApprovals(reads, auth, pending, scopes);
  const viewed = [];
  for (const approval of current) {
    const scope = scopes.get(approval.id);
    const view = await viewLanding(reads, auth, approval);
    viewed.push(
      scope ? viewMay(auth, view, scope, dismissable.has(approval.id)) : view
    );
  }
  return viewed;
};
