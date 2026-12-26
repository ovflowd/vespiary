import { z } from 'zod';

import { can } from '#access/index.mjs';
import { principalOf } from '#access/principal.mjs';
import { conflict, forbidden, isVespiaryError } from '#core/errors.mjs';
import { newId } from '#core/ids.mjs';
import { checkLandingChoice } from '#git/queue/landing-decision.mjs';
import { decisionAnswer, isDecision } from '#services/decision-input.mjs';
import { decisionDetail } from '#services/decisions.mjs';

import { audit } from '../audit.mjs';
import { actorOf, authOf } from '../auth/caller.mjs';
import { visibleApproval } from '../auth/scope/visibility.mjs';
import { validate } from '../validation.mjs';
import { consumePasskey } from './merge-queue.mjs';

/** @import { Approval, PersonPermissions } from '#services/types.d.ts' */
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
 * Who decides, as the approvals service checks it: an admin as an owner, a
 * dashboard session as its person, whose permissions may leave out the
 * approval's project.
 *
 * @param {Auth} auth - The caller
 * @returns {{ roles: string[], permissions: PersonPermissions | null }} The
 * roles and own permissions to decide with
 */
export const deciderOf = auth =>
  auth.role === 'admin'
    ? { roles: ['owner'], permissions: null }
    : {
        roles: [...(auth.personRoles ?? [])],
        permissions: auth.personPermissions ?? null,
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

/** @type {RouteSpec['handler']} */
export const bulkApprove = async (ctx, request) => {
  const auth = authOf(request);
  assertOwner(auth);
  const { ids } = validate(bulkBody, request.body, 'body');
  if (auth.via === 'web') {
    await consumePasskey(ctx, auth, 'bulk approval');
  }
  const { batch, decided, skipped } = await runBatch(ids, (id, key) =>
    ctx.services.approvals.approveSelected(id, key, {
      ...deciderOf(auth),
      by: auth.personId ? `person:${auth.personId}` : auth.actor,
      principal: auth.personId ?? auth.actor,
      via: auth.via,
    })
  );
  return { batch, approved: decided, skipped };
};

/**
 * @param {string[]} ids - Selected ids or refs
 * @param {(id:string,batch:string)=>Promise<string>} apply - Decide one request
 * @returns {Promise<{ batch: string, decided: string[], skipped: { id: string, reason: string }[] }>}
 * Completed decisions and the reasons other selections were skipped.
 */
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
        !['E_CONFLICT', 'E_FORBIDDEN', 'E_INVALID', 'E_NOT_FOUND'].includes(
          error.code
        )
      ) {
        throw error;
      }
      skipped.push({ id, reason: error.message });
    }
  }
  return { batch, decided, skipped };
}

/**
 * @param {RouteContext} ctx - Services
 * @param {Auth} auth - Caller
 * @param {Approval} pending - Visible request
 * @param {z.output<typeof decisionAnswer> & {confirmLanding?:()=>Promise<void>}} input - Answer with optional batch confirmation
 * @returns {Promise<Approval>} The updated request with its recorded decision.
 */
export async function answerDecision(
  ctx,
  auth,
  pending,
  { confirmLanding, ...answer }
) {
  const actor = auth.personId ? `person:${auth.personId}` : auth.actor;
  const landing = await checkLandingChoice(ctx, pending, answer.option, actor);
  if (landing?.lands) {
    const confirm = confirmLanding ?? (() => consumePasskey(ctx, auth));
    await confirm();
  }
  const { selfDecision: _selfDecision, ...approval } =
    await ctx.services.approvals.decide(pending.id, {
      ...answer,
      approve: true,
      by: actor,
      via: auth.via,
      principal: principalOf(auth),
      passkeyConfirmed: landing?.lands === true,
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
  /**
   * Apply the requested operation while retaining the batch's shared choice and passkey state.
   * @param {string} id - Selected approval
   * @param {string} batch - Batch identifier
   * @returns {Promise<string>}
   * The id of the request whose decision was recorded.
   */
  const decideOne = async (id, batch) => {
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
        principal: principalOf(auth),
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
  if (
    option.action?.type === 'reauthorize' ||
    option.action?.type === 'accept_terms'
  ) {
    throw conflict('Complete this option on the individual card');
  }
  return option.action?.type;
}
