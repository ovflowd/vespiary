import { z } from 'zod';

import { can } from '#access/index.mjs';
import { MINUTE_MS, REF_ALPHABET } from '#core/constants.mjs';
import { conflict, forbidden, isVespiaryError } from '#core/errors.mjs';
import { newId } from '#core/ids.mjs';
import { checkLandingChoice } from '#git/landing-decision.mjs';
import { createApprovalSchema } from '#services/approval-input.mjs';
import {
  APPROVAL_LONG_REF_LENGTH,
  APPROVAL_SHORT_REF_LENGTH,
} from '#services/constants.mjs';
import { decisionAnswer, isDecision } from '#services/decision-input.mjs';
import { ruleInput } from '#services/standing-approvals.mjs';
import { idCursor } from '#services/utils.mjs';

import {
  jobFor,
  requireAction,
  requireAdmin,
  requireRead,
  requireRole,
} from '../auth/guard.mjs';
import { readScope, visibleApproval } from '../auth/scope.mjs';
import { MAX_APPROVAL_WAIT_SEC } from '../constants.mjs';
import { actorOf, audit, authOf, mountRoutes, validate } from '../helpers.mjs';
import { consumePasskey } from './merge-queue.mjs';

/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import { PersonPermissions } from '#services/types.d.ts' */
/** @import { Auth, RouteContext, RouteSpec } from '../types.d.ts' */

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

export const decisionBody = z.strictObject({
  reviewChoice: z.enum(['land', 'another', 'three', 'sweep']).optional(),
  confirm: z.string().min(1).max(100).optional(),
});

export const bulkBody = z.strictObject({
  ids: z.array(z.string().min(1).max(100)).min(1).max(10000),
});
export const standingRuleBody = ruleInput.extend({
  ownerId: z.string().min(1).max(100).optional(),
});

/** @param {Auth} auth - Caller authenticated at the boundary */
const assertOwner = auth => {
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
const bulkApprove = async (ctx, request) => {
  const auth = authOf(request);
  assertOwner(auth);
  const { ids } = validate(bulkBody, request.body, 'body');
  if (auth.via === 'web') {
    await consumePasskey(ctx, auth, 'bulk approval');
  }
  const batch = newId('batch');
  const approved = [];
  const skipped = [];
  for (const id of new Set(ids)) {
    try {
      const ref = await ctx.services.approvals.approveSelected(id, batch, {
        ...deciderOf(auth),
        by: auth.personId ? `person:${auth.personId}` : auth.actor,
        principal: auth.personId ?? auth.actor,
        via: auth.via,
      });
      approved.push(ref);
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
  return { batch, approved, skipped };
};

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
  const projectIds = await readScope(ctx.services, authOf(request));
  const approvals = await ctx.services.approvals.list({
    ...query,
    projectIds,
  });

  return { approvals };
};

/**
 * Reads one approval by its reference.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The approval
 */
const getApproval = (ctx, request) => {
  const { ref } = validate(refParams, request.params, 'params');

  return visibleApproval(ctx.services, authOf(request), ref);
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
    requesterId: auth.personId ?? auth.principal ?? auth.actor,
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
 * Who decides, as the approvals service checks it: an admin as an owner, a
 * dashboard session as its person, whose permissions may leave out the
 * approval's project.
 *
 * @param {Auth} auth - The caller
 * @returns {{ roles: string[], permissions: PersonPermissions | null }} The
 * roles and own permissions to decide with
 */
const deciderOf = auth =>
  auth.role === 'admin'
    ? { roles: ['owner'], permissions: null }
    : {
        roles: [...(auth.personRoles ?? [])],
        permissions: auth.personPermissions ?? null,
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
      request.body ?? {},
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
        principal: auth.personId ?? auth.principal ?? auth.actor,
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
  const actor = auth.personId ? `person:${auth.personId}` : auth.actor;
  const landing = await checkLandingChoice(ctx, pending, answer.option, actor);
  if (landing) {
    await consumePasskey(ctx, auth);
  }
  const { selfDecision: _selfDecision, ...approval } =
    await ctx.services.approvals.decide(pending.id, {
      ...answer,
      approve: true,
      by: actor,
      via: auth.via,
      principal: auth.personId ?? auth.principal ?? auth.actor,
      passkeyConfirmed: landing,
      ...deciderOf(auth),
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
