import { z } from 'zod';

import { askerOf } from '#access/principal.mjs';
import { approvalAction, isConfirmed } from '#access/sensitive.mjs';
import { REF_ALPHABET } from '#core/constants.mjs';
import { conflict, forbidden } from '#core/errors.mjs';
import { mayDecide } from '#services/approval-decision.mjs';
import { createApprovalSchema } from '#services/approval-input.mjs';
import {
  APPROVAL_LONG_REF_LENGTH,
  APPROVAL_SHORT_REF_LENGTH,
  SYSTEM_UPDATE_KIND,
} from '#services/constants.mjs';
import { decisionAnswer, isDecision } from '#services/decision-input.mjs';
import { idCursor } from '#services/input-schemas.mjs';
import { listView, viewApprovals } from '#services/list-view.mjs';

import { audit } from '../audit.mjs';
import { actorOf, authOf } from '../auth/caller.mjs';
import {
  jobFor,
  requireAction,
  requireAdmin,
  requireRead,
  requireRole,
} from '../auth/guard.mjs';
import { readScope, visibleApproval } from '../auth/scope/visibility.mjs';
import { MAX_APPROVAL_WAIT_SEC } from '../constants.mjs';
import { mountRoutes } from '../mount-routes.mjs';
import { validate } from '../validation.mjs';
import {
  approvesMany,
  assertMayWithdraw,
  bulkApprove,
  bulkDecide,
  deciderOf,
  decisionBody,
  dismissApproval,
  DISMISS_ACTIONS,
  answerDecision,
  landsMany,
} from './approval-batch.mjs';
import { viewLanding, viewMay } from './approval-view.mjs';
import { optionAction } from './landing-action.mjs';
import {
  readRules,
  refParams,
  standsIn,
  withdrawRule,
  writeRule,
} from './standing-rules.mjs';

export { refParams, standingRuleBody } from './standing-rules.mjs';

/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import { SensitiveAction } from '#access/sensitive.mjs' */
/** @import { RouteContext, RouteSpec } from '../types.d.ts' */

export const approvalNoticeParams = z.strictObject({
  ref: z
    .string()
    .regex(
      new RegExp(
        `^(?:[${REF_ALPHABET}]{${APPROVAL_SHORT_REF_LENGTH}}|[${REF_ALPHABET}]{${APPROVAL_LONG_REF_LENGTH}})$`,
        'u'
      )
    ),
});

export const createBody = createApprovalSchema.omit({
  requesterId: true,
  requestedBy: true,
});

export const listQuery = z.object({
  jobId: z.string().min(1).max(100).optional(),
  fromExpiry: z.coerce.number().int().nonnegative().optional(),
  state: z
    .enum(['pending', 'approved', 'denied', 'expired', 'cancelled', 'decided'])
    .optional(),
  view: listView,
  q: z.string().max(200).optional(),
  kinds: z
    .string()
    .max(1000)
    .transform(value => value.split(',').filter(Boolean))
    .optional(),
  before: idCursor.optional(),
  limit: z.coerce.number().int().min(1).max(1000).optional(),
});

export const waitQuery = z.object({
  wait: z.coerce.number().int().min(0).max(MAX_APPROVAL_WAIT_SEC).optional(),
});

/**
 * Approvals filtered by state and text, newest first, paged with `before`
 * and `limit`; those of the caller's projects' jobs only, when it is limited
 * to some.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ approvals: unknown[] }>} The approvals
 */
const listApprovals = async (ctx, request) => {
  const query = validate(listQuery, request.query, 'query');
  const auth = authOf(request);
  const projectIds = await readScope(ctx.services, auth);
  const found = await ctx.services.approvals.list({
    ...query,
    projectIds,
  });
  const approvals = [];
  for (const approval of found) {
    const viewed = await viewLanding(ctx, auth, approval);
    const offered = await viewMay(ctx, auth, viewed);
    approvals.push(offered);
  }

  return {
    approvals: viewApprovals(approvals, query.view),
  };
};

/**
 * Reads one approval by its reference.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The approval
 */
const getApproval = async (ctx, request) => {
  const { ref } = validate(refParams, request.params, 'params');
  const auth = authOf(request);
  const approval = await visibleApproval(ctx.services, auth, ref);
  const viewed = await viewLanding(ctx, auth, approval);

  return viewMay(ctx, auth, viewed);
};

/**
 * Asks people for an approval. Long-poll: with `?wait=<sec>` the response is
 * held until the approval is decided, expires, or the wait runs out.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<unknown>} The approval as created, or as it stands after
 * the wait (201)
 */
const requestApproval = async (ctx, request, reply) => {
  const { services, clock } = ctx;
  const body = validate(createBody, request.body, 'body');
  const { wait } = validate(waitQuery, request.query, 'query');
  const auth = authOf(request);
  const approval = await services.approvals.create({
    ...body,
    jobId: jobFor(auth, body.jobId),
    requestedBy: auth.actor,
    requesterId: askerOf(auth),
  });

  await audit(services, request, {
    action: 'approval.request',
    target: approval.ref,
    data: { kind: approval.kind, summary: approval.summary },
  });

  reply.status(201);

  if (!wait) {
    return approval;
  }

  const remainingMs = Math.min(
    wait * 1000,
    Math.max(0, approval.expiresAt - clock.now()) + 1000
  );

  const answer = await services.approvals.waitFor(approval.id, remainingMs);

  if (answer.state === 'approved') {
    const { ok, reason } = services.approvals.answerStands(answer);

    if (!ok) {
      throw forbidden(String(reason));
    }
  }

  return answer;
};

/**
 * What approving a request does that is on the list of sensitive actions.
 * One's own system upgrade needs a confirmation newer than the request, so
 * that asking for it and approving it are two decisions. So do the open findings
 * of a review: a passkey from before says nothing about them.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<SensitiveAction | null>} The action
 */
const approves = async (ctx, request) => {
  const { ref } = validate(refParams, request.params, 'params');
  const { reviewChoice } = validate(decisionBody, request.body ?? {}, 'body');
  const auth = authOf(request);
  const pending = await visibleApproval(ctx.services, auth, ref);
  const scope = await ctx.services.approvals.scopeOf(pending);
  // Whoever may give it needs the passkey an owner would: accepting the open
  // findings of a review is a landing.
  const action = approvalAction(pending, {
    approve: true,
    reviewChoice,
    owner: mayDecide(deciderOf(auth), pending, scope),
  });
  const own =
    pending.kind === SYSTEM_UPDATE_KIND &&
    auth.personId &&
    pending.requesterPersonId === auth.personId;

  return action && (own || reviewChoice === 'land')
    ? { ...action, since: pending.createdAt }
    : action;
};

/**
 * What choosing an option of a decision does that is on the list. An option
 * that lands is not: `answerDecision` asks about a landing.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<SensitiveAction | null>} The action
 */
const chooses = async (ctx, request) => {
  const { ref } = validate(refParams, request.params, 'params');
  const { option } = validate(decisionAnswer, request.body, 'body');
  const auth = authOf(request);
  const pending = await visibleApproval(ctx.services, auth, ref);

  // Nobody but an owner may choose what asks for one, passkey or not.
  return isDecision(pending) && auth.role === 'admin'
    ? optionAction(ctx, pending, option)
    : null;
};

/**
 * A handler that approves or denies an approval, as an owner or as the
 * signed-in person.
 *
 * @param {'approve' | 'deny'} action - The decision
 * @returns {RouteSpec['handler']} The handler
 */
const decide = action =>
  async function decideHandler(ctx, request) {
    const { ref } = validate(refParams, request.params, 'params');
    const auth = authOf(request);

    const pending = await visibleApproval(ctx.services, auth, ref);
    const { confirm, reviewChoice } = validate(
      decisionBody,
      request.body,
      'body'
    );
    const { createdAt } = pending;
    const now = ctx.clock.now();
    const named = confirm === pending.ref;
    const passkey =
      action === 'approve' && named && isConfirmed(auth, now, createdAt);

    const { selfDecision, ...approval } = await ctx.services.approvals.decide(
      pending.id,
      {
        reviewChoice,
        passkeyConfirmed: passkey,
        freshPasskey: isConfirmed(auth, now),
        named,
        approve: action === 'approve',
        by: auth.actor,
        principal: askerOf(auth),
        via: auth.via,
        ...deciderOf(auth),
      }
    );

    await audit(ctx.services, request, {
      action: `approval.${action}`,
      target: approval.ref,
      data: {
        kind: approval.kind,
        reviewChoice,
        ...(selfDecision && {
          selfDecision,
          selfApproved: true,
        }),
      },
    });

    return approval;
  };

/** @type {RouteSpec['handler']} */
const choose = async (ctx, request) => {
  const { ref } = validate(refParams, request.params, 'params');
  const answer = validate(decisionAnswer, request.body, 'body');
  const auth = authOf(request);
  const pending = await visibleApproval(ctx.services, auth, ref);
  if (!isDecision(pending)) {
    throw conflict('This approval has no decision options');
  }
  return answerDecision(ctx, auth, pending, answer);
};

/** @type {RouteSpec['handler']} */
const dismiss = async (ctx, request) => {
  const { ref } = validate(refParams, request.params, 'params');
  const auth = authOf(request);
  const pending = await visibleApproval(ctx.services, auth, ref);
  const approval = await dismissApproval(ctx, auth, pending);

  await audit(ctx.services, request, {
    action: 'approval.dismiss',
    target: approval.ref,
    data: { kind: approval.kind },
  });

  return approval;
};

/**
 * Cancels a pending approval, as who manages its project may.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The approval
 */
const cancelApproval = async (ctx, request) => {
  const { ref } = validate(refParams, request.params, 'params');
  const auth = authOf(request);
  const pending = await visibleApproval(ctx.services, auth, ref);
  await assertMayWithdraw(ctx, auth, pending);
  const approval = await ctx.services.approvals.cancel(
    pending.id,
    actorOf(request)
  );

  await audit(ctx.services, request, {
    action: 'approval.cancel',
    target: approval.ref,
  });

  return approval;
};

/** @type {RouteSpec[]} */
const ROUTES = [
  {
    method: 'POST',
    url: '/approvals/bulk-approve',
    preHandler: requireAdmin(),
    sensitive: { lines: ['approvals'], action: approvesMany },
    handler: bulkApprove,
  },
  {
    method: 'POST',
    url: '/approvals/bulk-decide',
    preHandler: requireAction(['approve', 'steer']),
    sensitive: { lines: ['landing'], action: landsMany },
    handler: bulkDecide,
  },
  {
    method: 'GET',
    url: '/standing-approvals',
    preHandler: requireAdmin(),
    handler: readRules,
  },
  {
    method: 'POST',
    url: '/standing-approvals',
    preHandler: requireAdmin(),
    sensitive: { lines: ['approvals'], action: standsIn },
    handler: writeRule(false),
  },
  {
    method: 'POST',
    url: '/standing-approvals/:ref',
    preHandler: requireAdmin(),
    sensitive: { lines: ['approvals'], action: standsIn },
    handler: writeRule(true),
  },
  {
    method: 'DELETE',
    url: '/standing-approvals/:ref',
    preHandler: requireAdmin(),
    handler: withdrawRule,
  },
  {
    method: 'GET',
    url: '/approvals',
    config: { etag: true },
    preHandler: requireRead(),
    handler: listApprovals,
  },
  {
    method: 'GET',
    url: '/approvals/:ref',
    preHandler: requireRead(),
    handler: getApproval,
  },
  {
    method: 'POST',
    url: '/approvals',
    preHandler: requireRole('orchestrator', 'agent'),
    handler: requestApproval,
  },
  {
    method: 'POST',
    url: '/approvals/:ref/approve',
    preHandler: requireAction('approve'),
    sensitive: {
      lines: ['approvals', 'landing', 'updates'],
      action: approves,
    },
    handler: decide('approve'),
  },
  {
    method: 'POST',
    url: '/approvals/:ref/deny',
    preHandler: requireAction('approve'),
    handler: decide('deny'),
  },
  {
    method: 'POST',
    url: '/approvals/:ref/choose',
    preHandler: requireAction('steer'),
    sensitive: { lines: ['landing', 'commands', 'approvals'], action: chooses },
    handler: choose,
  },
  {
    method: 'POST',
    url: '/approvals/:ref/dismiss',
    preHandler: requireAction(DISMISS_ACTIONS),
    handler: dismiss,
  },
  {
    method: 'POST',
    url: '/approvals/:ref/cancel',
    preHandler: requireAction('manage'),
    handler: cancelApproval,
  },
];

/**
 * Register approvals and owner rule routes.
 * @param {FastifyInstance} app - The /api/v1 scope
 * @param {RouteContext} ctx - The route context
 * @returns {Promise<void>}
 */
export const registerApprovalRoutes = async (app, ctx) => {
  mountRoutes(app, ctx, ROUTES);
};
