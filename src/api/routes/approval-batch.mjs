import { z } from 'zod';

import { can } from '#access/index.mjs';
import { askerOf } from '#access/principal.mjs';
import { assertConfirmed, counted, isConfirmed } from '#access/sensitive.mjs';
import { conflict, forbidden, isVespiaryError } from '#core/errors.mjs';
import { assertTokenWork } from '#git/queue/landing-approval.mjs';
import {
  assertMayDismissLanding,
  checkLandingChoice,
  landingItem,
  landingWork,
  notePasskey,
} from '#git/queue/landing-decision.mjs';
import {
  decisionAnswer,
  isDecision,
  opensOwnerDialog,
} from '#services/decision-input.mjs';
import { decisionDetail } from '#services/decisions.mjs';
import { noteTokenLanding } from '#services/token-landings.mjs';

import { audit } from '../audit.mjs';
import { actorOf, authOf } from '../auth/caller.mjs';
import {
  assertMayIn,
  hasAction,
  holdsEverywhere,
  isPerson,
  isPersonToken,
  principalOf,
  refusal,
} from '../auth/rights.mjs';
import { visibleApproval } from '../auth/scope/visibility.mjs';
import { validate } from '../validation.mjs';
import { runBatch } from './approval-run.mjs';
import { optionAction } from './landing-action.mjs';
import { assertLandingConfirmed } from './merge-queue.mjs';
import { proofOf } from './token-landing.mjs';

/** @import { Approval, ApprovalDecision, Permission } from '#services/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { FastifyRequest } from 'fastify' */
/** @import { SensitiveAction } from '#access/sensitive.mjs' */
/** @import { Auth, RouteContext, RouteSpec } from '../types.d.ts' */

export const decisionBody = z.strictObject({
  reviewChoice: z.enum(['land', 'another', 'three', 'sweep']).optional(),
  confirm: z.string().min(1).max(100).optional(),
});

export const bulkBody = z.strictObject({
  ids: z.array(z.string().min(1).max(100)).min(1).max(10000),
});
export const bulkDecisionBody = z.discriminatedUnion('action', [
  bulkBody.extend({ action: z.literal('land') }),
  bulkBody.extend({ action: z.literal('deny') }),
  bulkBody.extend({ action: z.literal('cancel') }),
  bulkBody.extend({ action: z.literal('dismiss') }),
  bulkBody.extend({
    action: z.literal('review'),
    reviewChoice: decisionBody.shape.reviewChoice.unwrap(),
  }),
  bulkBody.extend({ action: z.literal('choose'), ...decisionAnswer.shape }),
]);

/**
 * Who decides, as the approvals service checks it: an admin as an owner,
 * anybody else as the person they act as, whose permissions may leave out the
 * approval's project.
 *
 * @param {Auth} auth - The caller
 * @returns {Pick<ApprovalDecision, 'roles' | 'permissions'>} The roles, groups
 * and own permissions to decide with
 */
export const deciderOf = auth =>
  auth.role === 'admin'
    ? { roles: ['owner'], permissions: null }
    : { ...principalOf(auth), roles: [...(auth.personRoles ?? [])] };

/**
 * Throws unless the caller may withdraw a request: who manages its project, or
 * every project where it is of none.
 *
 * @param {Auth} auth - The caller
 * @param {{ id: string, name: string } | null} project - The request's
 * @returns {void}
 */
export const refuseWithdrawer = (auth, project) => {
  if (project) {
    assertMayIn(auth, 'manage', project);
  } else if (
    isPerson(auth) &&
    auth.role !== 'admin' &&
    !holdsEverywhere(auth, 'manage')
  ) {
    throw forbidden('Only who manages every project may withdraw this');
  }
};

/**
 * `refuseWithdrawer` with the request's project as it is stored now.
 *
 * @param {Pick<RouteContext, 'services'>} ctx - Services
 * @param {Auth} auth - The caller
 * @param {Approval} approval - The request
 * @returns {Promise<void>}
 */
export const assertMayWithdraw = async (ctx, auth, approval) => {
  const project = await ctx.services.approvals.projectOf(approval);

  refuseWithdrawer(auth, project);
};

/** @param {Auth} auth - Caller authenticated at the boundary */
export const assertOwner = auth => {
  if (
    auth.via !== 'socket' &&
    !(
      auth.via === 'web' &&
      auth.personId &&
      can({ roles: auth.personRoles ?? [] }, 'instance.owner')
    )
  ) {
    throw forbidden('An owner session or the local admin socket is required');
  }
};

/**
 * Approving many requests with one answer.
 *
 * @param {RouteContext} _ctx - Services
 * @param {FastifyRequest} request - The request
 * @returns {SensitiveAction} The action
 */
export const approvesMany = (_ctx, request) => {
  // A token may not, whatever it sends.
  if (authOf(request).via === 'token') {
    return { line: 'approvals', sentence: 'Approve many requests at once' };
  }

  const { ids } = validate(bulkBody, request.body, 'body');
  const count = new Set(ids).size;

  return {
    line: 'approvals',
    sentence: `Approve ${counted(count, 'request')}${count > 1 ? ' at once' : ''}`,
  };
};

/**
 * The selected requests that the caller may see.
 *
 * @param {RouteContext} ctx - Services
 * @param {Auth} auth - Caller
 * @param {string[]} ids - The selection
 * @returns {Promise<Approval[]>} The requests
 */
const selectedApprovals = async (ctx, auth, ids) => {
  const found = [];

  for (const id of new Set(ids)) {
    try {
      const pending = await visibleApproval(ctx.services, auth, id);
      found.push(pending);
    } catch (error) {
      // The batch itself reports an id that names nothing.
      if (!isVespiaryError(error) || error.code !== 'E_NOT_FOUND') {
        throw error;
      }
    }
  }

  return found;
};

/**
 * How many of the selected decisions this option would land.
 *
 * @param {RouteContext} ctx - Services
 * @param {Auth} auth - Caller
 * @param {{ ids: string[], option?: string }} input - The selection; without an
 * option, whichever lands
 * @returns {Promise<number>} The count
 */
const countLandings = async (ctx, auth, { ids, option }) => {
  const selected = await selectedApprovals(ctx, auth, ids);

  return selected.filter(
    pending =>
      isDecision(pending) &&
      decisionDetail(pending).options.some(
        ({ label, action }) =>
          action?.type === 'land' && (!option || label === option)
      )
  ).length;
};

/**
 * What one answer to many requests accepts or lands, or null for any other.
 * Asked for the whole selection, since a refusal of a single request only
 * skips it.
 *
 * @param {RouteContext} ctx - The services
 * @param {FastifyRequest} request - The request
 * @returns {Promise<SensitiveAction | null>} The action
 */
export const landsMany = async (ctx, request) => {
  const input = validate(bulkDecisionBody, request.body, 'body');
  const auth = authOf(request);

  if (input.action === 'review' && input.reviewChoice === 'land') {
    const selected = await selectedApprovals(ctx, auth, input.ids);

    return {
      line: 'landing',
      since: Math.max(...selected.map(({ createdAt }) => createdAt)),
      sentence: `Accept the open findings of ${counted(new Set(input.ids).size, 'review')}`,
    };
  }

  // Anybody else is refused request by request, with the reason.
  if (!['choose', 'land'].includes(input.action) || auth.via !== 'web') {
    return null;
  }

  const count = await countLandings(ctx, auth, {
    ids: input.ids,
    option: input.action === 'choose' ? input.option : undefined,
  });

  return count
    ? {
        line: 'landing',
        sessionOnly: true,
        sentence: `Land the tested work of ${counted(count, 'decision')}`,
      }
    : null;
};

/** @type {RouteSpec['handler']} */
export const bulkApprove = async (ctx, request) => {
  const auth = authOf(request);
  assertOwner(auth);
  const { ids } = validate(bulkBody, request.body, 'body');
  // As of the route's check, so that a long batch does not run out of time.
  const freshPasskey = isConfirmed(auth, ctx.clock.now());
  const { batch, decided, skipped } = await runBatch(ids, (id, key) =>
    ctx.services.approvals.approveSelected(id, key, {
      ...deciderOf(auth),
      by: auth.personId ? `person:${auth.personId}` : auth.actor,
      principal: askerOf(auth),
      via: auth.via,
      freshPasskey,
    })
  );
  return { batch, approved: decided, skipped };
};

/** A landing takes a passkey, or a person's token for work they did not ask
 * for.
 * @param {RouteContext} ctx - Services
 * @param {Auth} auth - Caller
 * @param {Approval} pending - Landing decision
 * @param {{ actor: string, now?: number }} by - Who approves, and as of when */
const confirmLanding = async (ctx, auth, pending, { actor, now }) => {
  const project = await ctx.services.approvals.projectOf(pending);
  await assertLandingConfirmed(
    ctx,
    auth,
    `Land the tested work of the decision ${pending.ref}`,
    { project: project ?? undefined, now, token: true }
  );
  if (isPersonToken(auth)) {
    const work = await landingWork(ctx, pending);
    if (!work) {
      throw conflict('Tested candidate changed');
    }
    await assertTokenWork(ctx, work.lane, work.entry, actor);
  }
  await notePasskey(ctx, pending, { by: actor, passkey: proofOf(auth) });
};

/**
 * @param {RouteContext} ctx - Services
 * @param {Auth} auth - Caller
 * @param {Approval} pending - Visible request
 * @param {z.output<typeof decisionAnswer> & { now?: number }} input - The chosen
 * option and note, and `now` as of `assertConfirmed`, which a batch passes
 * @returns {Promise<Approval>} The updated request with its recorded decision.
 */
export async function answerDecision(ctx, auth, pending, { now, ...answer }) {
  const actor = auth.personId ? `person:${auth.personId}` : auth.actor;
  const landing = await checkLandingChoice(ctx, pending, answer.option, actor);
  // Not on `optionAction`: the CLI on the server is refused a landing too.
  if (landing?.lands) {
    await confirmLanding(ctx, auth, pending, { actor, now });
  }
  // The route asked before. What is vouched for below is checked here, in case
  // the decision only became one that needs it since.
  // Anybody but an owner is refused by the decision itself, so is asked nothing.
  let action = null;
  if (auth.role === 'admin') {
    action = await optionAction(ctx, pending, answer.option);
  }
  await assertConfirmed(ctx, auth, action, now);
  const { selfDecision: _selfDecision, ...approval } =
    await ctx.services.approvals.decide(pending.id, {
      ...answer,
      approve: true,
      by: actor,
      via: auth.via,
      principal: askerOf(auth),
      passkeyConfirmed: landing?.lands === true || action !== null,
      freshPasskey: isConfirmed(auth, now ?? ctx.clock.now()),
      landingChecked: landing?.allowed,
      ownLanding: landing?.own,
      ...deciderOf(auth),
    });
  if (landing?.lands && isPersonToken(auth)) {
    await noteTokenLanding(ctx, auth, String(landingItem(pending)));
  }
  return approval;
}

/** What a batch action takes somewhere before any of it is looked at. */
const BATCH_TAKES = /** @type {const} */ ({
  choose: ['steer'],
  land: ['steer', 'land'],
  cancel: ['manage'],
});

/** What a caller needs somewhere to dismiss anything.
 * @type {Permission[]} */
export const DISMISS_ACTIONS = ['approve', 'steer'];

/** @param {Auth} auth - Caller
 * @returns {Parameters<ModuleContext['services']['approvals']['dismiss']>[1]}
 * Who dismisses, as the approvals service takes it */
const dismisserOf = auth => ({
  by: auth.actor,
  via: auth.via,
  principal: askerOf(auth),
  ...deciderOf(auth),
});

/**
 * @param {ModuleContext} ctx - Services
 * @param {Auth} auth - Caller
 * @param {Approval} pending - Visible request
 * @returns {Promise<void>} Refuses whoever may not close it for everybody,
 * as far as its landing goes
 */
const assertMayCloseLanding = (ctx, auth, pending) => {
  const actor = auth.personId ? `person:${auth.personId}` : auth.actor;

  return assertMayDismissLanding(ctx, pending, actor);
};

/**
 * @param {ModuleContext} ctx - Services
 * @param {Auth} auth - Caller
 * @param {Approval} pending - Visible request
 * @returns {Promise<Approval>} The request, closed without an answer
 */
export async function dismissApproval(ctx, auth, pending) {
  await assertMayCloseLanding(ctx, auth, pending);
  return ctx.services.approvals.dismiss(pending.id, dismisserOf(auth));
}

/**
 * Which requests the dismiss route would let the caller close: what its guard
 * and `dismissApproval` check.
 *
 * @param {ModuleContext} ctx - Services
 * @param {Auth} auth - Caller
 * @param {readonly Approval[]} approvals - Visible pending requests
 * @param {Awaited<ReturnType<ModuleContext['services']['approvals']['scopesOf']>>} scopes - Their projects
 * @returns {Promise<Set<string>>} The ids of those they may
 */
export async function mayDismissApprovals(ctx, auth, approvals, scopes) {
  if (!DISMISS_ACTIONS.some(action => hasAction(auth, action))) {
    return new Set();
  }
  const closable = [];
  for (const pending of approvals) {
    try {
      await assertMayCloseLanding(ctx, auth, pending);
      closable.push(pending);
    } catch (error) {
      // Dismissing would fail the same way, and the list still has to open.
      if (!isVespiaryError(error)) {
        throw error;
      }
    }
  }
  return ctx.services.approvals.mayDismiss(closable, dismisserOf(auth), scopes);
}

/** @param {RouteContext} ctx - Services
 * @param {Parameters<RouteSpec['handler']>[1]} request - The batch request
 * @param {Approval} pending - Visible selection
 * @param {string} batch - Batch identifier
 * @returns {Promise<string>} Reference of the dismissed request */
async function dismissSelected(ctx, request, pending, batch) {
  await dismissApproval(ctx, authOf(request), pending);
  await audit(ctx.services, request, {
    action: 'approval.dismiss',
    target: pending.ref,
    data: { kind: pending.kind, batch },
  });
  return pending.ref;
}

/** Accepting open findings takes a confirmation newer than the request.
 * @param {Auth} auth - Caller
 * @param {Approval} pending - Selected review
 * @param {string|undefined} choice - Review action
 * @param {number} now - When the batch was sent
 * @returns {boolean} Whether a passkey confirmed that the review lands */
function confirmsReview(auth, pending, choice, now) {
  if (choice !== 'land') {
    return false;
  }
  if (!isConfirmed(auth, now, pending.createdAt)) {
    throw forbidden('Confirm with your passkey after the review request.');
  }
  return true;
}

/** @type {RouteSpec['handler']} */
export const bulkDecide = async (ctx, request) => {
  const auth = authOf(request);
  const input = validate(bulkDecisionBody, request.body, 'body');
  // As for one approval: whoever may nowhere is refused, not skipped.
  const takes = BATCH_TAKES[/** @type {'choose'} */ (input.action)] ?? [];
  const missing = takes.find(permission => !hasAction(auth, permission));
  if (missing) {
    throw forbidden(refusal(auth, missing));
  }
  const now = ctx.clock.now();
  const reviewChoice =
    input.action === 'review' ? input.reviewChoice : undefined;
  /** @type {{type:string|undefined}|undefined} */
  let effect;
  /**
   * Apply the requested operation while retaining the batch's shared choice and passkey state.
   * @param {string} id - Selected approval
   * @param {string} batch - Batch identifier
   * @returns {Promise<string>}
   * The id of the request whose decision was recorded.
   */
  const decideOne = async (id, batch) => {
    const pending = await visibleApproval(ctx.services, auth, id);
    if (input.action === 'land' || input.action === 'choose') {
      const { option, note } =
        input.action === 'land' ? landingOption(pending) : input;
      const type = checkOption(pending, option);
      effect ??= { type };
      if (effect.type !== type) {
        throw conflict('This option does something else on this decision');
      }
      const given = { option, note, now };
      const answer = await answerDecision(ctx, auth, pending, given);
      return answer.ref;
    }
    if (input.action === 'dismiss') {
      return dismissSelected(ctx, request, pending, batch);
    }
    if (isDecision(pending)) {
      throw conflict('Choose one of the decision options');
    }
    const confirmed = confirmsReview(auth, pending, reviewChoice, now);
    if (input.action === 'cancel') {
      if (pending.kind === 'approval' || pending.kind === 'land') {
        throw conflict('This request cannot be withdrawn in bulk');
      }
      await assertMayWithdraw(ctx, auth, pending);
      await ctx.services.approvals.cancel(pending.id, actorOf(request));
    } else {
      await ctx.services.approvals.decide(pending.id, {
        reviewChoice,
        passkeyConfirmed: confirmed,
        freshPasskey: isConfirmed(auth, now),
        approve: input.action === 'review',
        by: auth.actor,
        principal: askerOf(auth),
        via: auth.via,
        ...deciderOf(auth),
      });
    }
    await audit(ctx.services, request, {
      action: `approval.${input.action === 'review' ? 'approve' : input.action}`,
      target: pending.ref,
      data: { kind: pending.kind, batch, reviewChoice },
    });
    return pending.ref;
  };

  return runBatch(input.ids, decideOne);
};

/** @param {Approval} pending - Visible request
 * @param {string} label - Shared choice
 * @returns {string|undefined} What choosing it does */
function checkOption(pending, label) {
  if (!isDecision(pending)) {
    throw conflict('This approval has no decision options');
  }
  const option = decisionDetail(pending).options.find(
    item => item.label === label
  );
  if (!option) {
    throw conflict('This decision does not offer that option');
  }
  if (opensOwnerDialog(option.action) || option.action?.type === 'add_checks') {
    throw conflict('Complete this option on the individual card');
  }
  return option.action?.type;
}

/** @param {Approval} pending - Selected request
 * @returns {{option:string,note:undefined}} A landing action identified by the queue, never by its label */
function landingOption(pending) {
  const detail = decisionDetail(pending);
  const choice =
    detail.landing && detail.options.find(o => o.action?.type === 'land');
  if (!choice || !isDecision(pending)) {
    throw conflict('Only pending landing decisions can be approved together');
  }
  return { option: choice.label, note: undefined };
}
