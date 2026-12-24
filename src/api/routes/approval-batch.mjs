import { z } from 'zod';

import { can } from '#access/index.mjs';
import { assertConfirmed, counted } from '#access/sensitive.mjs';
import { conflict, forbidden, isVespiaryError } from '#core/errors.mjs';
import { newId } from '#core/ids.mjs';
import { checkLandingChoice } from '#git/landing-decision.mjs';
import {
  decisionAnswer,
  isDecision,
  opensOwnerDialog,
} from '#services/decision-input.mjs';
import { decisionDetail } from '#services/decisions.mjs';

import { askerOf, principalOf } from '../auth/rights.mjs';
import { visibleApproval } from '../auth/scope.mjs';
import { actorOf, audit, authOf, validate } from '../helpers.mjs';
import { optionAction } from './landing-action.mjs';
import { consumePasskey } from './merge-queue.mjs';

/** @import { Approval, ApprovalDecision } from '#services/types.d.ts' */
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
  bulkBody.extend({ action: z.literal('deny') }),
  bulkBody.extend({ action: z.literal('cancel') }),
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
 * What one answer to many requests accepts, or null for any other. Choosing
 * the option that lands keeps the rule of a landing, in `answerDecision`.
 *
 * @param {RouteContext} _ctx - Services
 * @param {FastifyRequest} request - The request
 * @returns {SensitiveAction | null} The action
 */
export const landsMany = (_ctx, request) => {
  const input = validate(bulkDecisionBody, request.body, 'body');

  return input.action === 'review' && input.reviewChoice === 'land'
    ? {
        line: 'landing',
        sentence: `Accept the open findings of ${counted(new Set(input.ids).size, 'review')}`,
      }
    : null;
};

/** @type {RouteSpec['handler']} */
export const bulkApprove = async (ctx, request) => {
  const auth = authOf(request);
  assertOwner(auth);
  const { ids } = validate(bulkBody, request.body, 'body');
  // As released: one sign-in of the last five minutes for one bulk approval.
  if (auth.via === 'web') {
    await consumePasskey(ctx, auth, 'bulk approval');
  }
  const { batch, decided, skipped } = await runBatch(ids, (id, key) =>
    ctx.services.approvals.approveSelected(id, key, {
      ...deciderOf(auth),
      by: auth.personId ? `person:${auth.personId}` : auth.actor,
      principal: askerOf(auth),
      via: auth.via,
    })
  );
  return { batch, approved: decided, skipped };
};

/** @param {string[]} ids - Selected ids or refs
 * @param {(id:string,batch:string)=>Promise<string>} apply - Decide one request */
async function runBatch(ids, apply) {
  const batch = newId('batch');
  const decided = [];
  const skipped = [];
  for (const id of new Set(ids)) {
    try {
      const ref = await apply(id, batch);
      decided.push(ref);
    } catch (error) {
      if (
        !isVespiaryError(error) ||
        ![
          'E_CONFLICT',
          'E_CONFIRM',
          'E_FORBIDDEN',
          'E_INVALID',
          'E_NOT_FOUND',
        ].includes(error.code)
      ) {
        throw error;
      }
      skipped.push({ id, reason: error.message });
    }
  }
  return { batch, decided, skipped };
}

/** @param {RouteContext} ctx - Services
 * @param {Auth} auth - Caller
 * @param {Approval} pending - Visible request
 * @param {z.output<typeof decisionAnswer> & {confirmLanding?:()=>Promise<void>}} input - Answer with optional batch confirmation */
export async function answerDecision(
  ctx,
  auth,
  pending,
  { confirmLanding, ...answer }
) {
  const actor = auth.personId ? `person:${auth.personId}` : auth.actor;
  const landing = await checkLandingChoice(ctx, pending, answer.option, actor);
  // A landing keeps its own rule: one per passkey sign-in, with no second step.
  if (landing?.lands) {
    const confirm = confirmLanding ?? (() => consumePasskey(ctx, auth));
    await confirm();
  }
  // The route asked before. What is vouched for below is checked here, in case
  // the decision only became one that needs it since.
  const action = await optionAction(ctx, pending, answer.option);
  await assertConfirmed(ctx, auth, action);
  const { selfDecision: _selfDecision, ...approval } =
    await ctx.services.approvals.decide(pending.id, {
      ...answer,
      approve: true,
      by: actor,
      via: auth.via,
      principal: askerOf(auth),
      passkeyConfirmed: landing?.lands === true || action !== null,
      onlyApprover: landing?.alone,
      ...deciderOf(auth),
    });
  return approval;
}

/** @type {RouteSpec['handler']} */
export const bulkDecide = async (ctx, request) => {
  const auth = authOf(request);
  const input = validate(bulkDecisionBody, request.body, 'body');
  if (input.action === 'choose' || input.action === 'cancel') {
    if (auth.role !== 'admin') {
      throw forbidden('Only admins can choose options or withdraw approvals');
    }
  }
  let confirmed = false;
  /** Revalidate every candidate but consume the sign-in only once. */
  async function confirmLanding() {
    if (!confirmed) {
      await consumePasskey(ctx, auth);
      confirmed = true;
    }
  }
  /** @type {{type:string|undefined}|undefined} */
  let effect;
  return runBatch(input.ids, async (id, batch) => {
    const pending = await visibleApproval(ctx.services, auth, id);
    if (input.action === 'choose') {
      const type = checkOption(pending, input.option);
      effect ??= { type };
      if (effect.type !== type) {
        throw conflict('This option does something else on this decision');
      }
      const answer = await answerDecision(ctx, auth, pending, {
        option: input.option,
        note: input.note,
        confirmLanding,
      });
      return answer.ref;
    }
    if (isDecision(pending)) {
      throw conflict('Choose one of the decision options');
    }
    const reviewChoice =
      input.action === 'review' ? input.reviewChoice : undefined;
    if (input.action === 'cancel') {
      if (pending.kind === 'approval' || pending.kind === 'land') {
        throw conflict('This request cannot be withdrawn in bulk');
      }
      await ctx.services.approvals.cancel(pending.id, actorOf(request));
    } else {
      await ctx.services.approvals.decide(pending.id, {
        reviewChoice,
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
  });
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
