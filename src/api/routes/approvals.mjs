import { z } from 'zod';

import { principalOf } from '#access/principal.mjs';
import { MINUTE_MS, REF_ALPHABET } from '#core/constants.mjs';
import { conflict, forbidden } from '#core/errors.mjs';
import { createApprovalSchema } from '#services/approval-input.mjs';
import {
  APPROVAL_LONG_REF_LENGTH,
  APPROVAL_SHORT_REF_LENGTH,
} from '#services/constants.mjs';
import { decisionAnswer, isDecision } from '#services/decision-input.mjs';
import { idCursor } from '#services/input-schemas.mjs';
import { listView, viewApprovals } from '#services/list-view.mjs';
import { ruleInput } from '#services/standing-approvals.mjs';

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
  assertOwner,
  bulkApprove,
  bulkDecide,
  deciderOf,
  decisionBody,
  dismissApproval,
  answerDecision,
} from './approval-batch.mjs';
import { viewLanding } from './approval-view.mjs';

/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import { RouteContext, RouteSpec } from '../types.d.ts' */

const STEP_UP_MAX_AGE_MS = 5 * MINUTE_MS;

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

export const refParams = z.strictObject({ ref: z.string().min(1).max(100) });

export const standingRuleBody = ruleInput.extend({
  ownerId: z.string().min(1).max(100).optional(),
});

/** @type {RouteSpec['handler']} */
const readRules = (ctx, request) => {
  assertOwner(authOf(request));
  return ctx.services.approvals.listRules();
};

/** @param {boolean} edit - Replace an existing rule
 * @returns {RouteSpec['handler']} Owner rule authoring handler */
const writeRule = edit => (ctx, request) => {
  const auth = authOf(request);
  assertOwner(auth);
  const { ownerId, ...body } = validate(standingRuleBody, request.body, 'body');
  const owner = auth.via === 'socket' ? ownerId : auth.personId;
  if (!owner || (auth.via === 'web' && ownerId && ownerId !== owner)) {
    throw forbidden('A standing approval must identify its authorizing owner');
  }
  const id = edit
    ? validate(refParams, request.params, 'params').ref
    : undefined;
  return ctx.services.approvals.saveRule(
    { id: owner, via: auth.via },
    body,
    id
  );
};

/** @type {RouteSpec['handler']} */
const withdrawRule = (ctx, request) => {
  const { actor, personId, via } = authOf(request);
  assertOwner(authOf(request));
  const { ref } = validate(refParams, request.params, 'params');
  return ctx.services.approvals.revokeRule(ref, {
    actor,
    actorPersonId: personId ?? undefined,
    via,
  });
};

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
  const listed = await ctx.services.approvals.list({
    ...query,
    projectIds,
  });
  const approvals = [];
  for (const approval of listed) {
    const viewed = await viewLanding(ctx, auth, approval, false);
    approvals.push(viewed);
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

  return viewLanding(ctx, auth, approval);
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
    requesterId: principalOf(auth),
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

  return services.approvals.waitFor(approval.id, remainingMs);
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
    const now = ctx.clock.now();
    const passkey =
      action === 'approve' &&
      auth.via === 'web' &&
      auth.credentialId &&
      auth.personId &&
      auth.authenticatedAt !== undefined &&
      auth.authenticatedAt > pending.createdAt &&
      auth.authenticatedAt <= now &&
      now - auth.authenticatedAt <= STEP_UP_MAX_AGE_MS &&
      confirm === pending.ref;

    const { selfDecision, ...approval } = await ctx.services.approvals.decide(
      pending.id,
      {
        reviewChoice,
        passkeyConfirmed: Boolean(passkey),
        approve: action === 'approve',
        by: auth.actor,
        principal: principalOf(auth),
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
 * Cancels a pending approval.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The approval
 */
const cancelApproval = async (ctx, request) => {
  const { ref } = validate(refParams, request.params, 'params');
  const approval = await ctx.services.approvals.cancel(ref, actorOf(request));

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
    handler: bulkApprove,
  },
  {
    method: 'POST',
    url: '/approvals/bulk-decide',
    preHandler: requireAction('approve'),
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
    handler: writeRule(false),
  },
  {
    method: 'POST',
    url: '/standing-approvals/:ref',
    preHandler: requireAdmin(),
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
    preHandler: requireAdmin(),
    handler: choose,
  },
  {
    method: 'POST',
    url: '/approvals/:ref/dismiss',
    preHandler: requireAction('approve'),
    handler: dismiss,
  },
  {
    method: 'POST',
    url: '/approvals/:ref/cancel',
    preHandler: requireAdmin(),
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
