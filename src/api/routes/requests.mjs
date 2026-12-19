import { z } from 'zod';

import { postSchema, requestTextSchema } from '#services/requests.mjs';
import { idCursor } from '#services/utils.mjs';

import {
  callerRef,
  requireAction,
  requireRead,
  requireRole,
} from '../auth/guard.mjs';
import { requestPosterOf, visibleRequest } from '../auth/scope.mjs';
import {
  actorOf,
  audit,
  authOf,
  idParams,
  mountRoutes,
  validate,
} from '../helpers.mjs';

/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import { RouteContext, RouteSpec } from '../types.d.ts' */

export const listQuery = z.object({
  status: z.enum(['open', 'closed']).optional(),
  offset: z.coerce.number().int().min(0).max(2147483647).optional(),
  before: idCursor.optional(),
  limit: z.coerce.number().int().min(1).max(1000).optional(),
});

export const postBody = postSchema.pick({
  title: true,
  text: true,
  priority: true,
  sessionId: true,
});

export const replyBody = z.strictObject({
  text: requestTextSchema,
  close: z.boolean().optional(),
});

/**
 * Requests by status, newest first, paged with `before` and `limit`; the
 * caller's own only, when it is limited to some projects.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ requests: unknown[],total:number }>} The requests
 */
const listRequests = async (ctx, request) => {
  const query = validate(listQuery, request.query, 'query');
  const filters = {
    ...query,
    personId: requestPosterOf(authOf(request)),
  };
  const requests = await ctx.services.requests.list(filters);
  const total = await ctx.services.requests.count(filters);
  return { requests, total };
};

/**
 * Reads one request with its replies.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The request
 */
const getRequest = (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');

  return visibleRequest(ctx.services, authOf(request), id);
};

/**
 * Posts a request for the orchestrator.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<unknown>} The posted request (201)
 */
const postRequest = async (ctx, request, reply) => {
  const body = validate(postBody, request.body, 'body');
  const auth = authOf(request);
  // An agent's request is information for the orchestrator: it never
  // outranks what people ask. Nor does that of a person who is not an owner,
  // as in chat, who also may not file it under someone's MCP session.
  const nonOwner = auth.via === 'web' && auth.role !== 'admin';
  const capped = auth.role === 'agent' || nonOwner;
  const created = await ctx.services.requests.post({
    ...body,
    priority: capped ? Math.min(body.priority, 0) : body.priority,
    sessionId: nonOwner ? null : body.sessionId,
    source: auth.via === 'web' ? 'web' : 'cli',
    personId: auth.via === 'web' ? (auth.personId ?? null) : null,
    fromLabel: auth.actor,
    accountRef: callerRef(auth),
  });

  await audit(ctx.services, request, {
    action: 'request.post',
    target: created.id,
    data: { title: created.title },
  });

  reply.status(201);

  return created;
};

/**
 * Replies to a request, optionally closing it.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<unknown>} The reply (201)
 */
const replyToRequest = async (ctx, request, reply) => {
  const { id } = validate(idParams, request.params, 'params');
  const body = validate(replyBody, request.body, 'body');
  const created = await ctx.services.requests.reply(id, body.text, {
    ...actorOf(request),
    close: body.close,
  });

  await audit(ctx.services, request, {
    action: 'request.reply',
    target: id,
    data: { close: Boolean(body.close) },
  });

  reply.status(201);

  return created;
};

/**
 * Closes a request for the caller and audits it; replies stay readable.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The closed request
 */
const closeRequest = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const closed = await ctx.services.requests.close(id, actorOf(request));

  await audit(ctx.services, request, { action: 'request.close', target: id });

  return closed;
};

/**
 * Reopens a closed request for the caller and audits it.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The reopened request
 */
const reopenRequest = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const reopened = await ctx.services.requests.reopen(id, actorOf(request));

  await audit(ctx.services, request, { action: 'request.reopen', target: id });

  return reopened;
};

/** @type {RouteSpec[]} */
const ROUTES = [
  {
    method: 'GET',
    url: '/requests',
    preHandler: requireRead(),
    handler: listRequests,
  },
  {
    method: 'GET',
    url: '/requests/:id',
    preHandler: requireRead(),
    handler: getRequest,
  },
  {
    method: 'POST',
    url: '/requests',
    preHandler: requireAction('request', 'orchestrator', 'agent'),
    handler: postRequest,
  },
  {
    method: 'POST',
    url: '/requests/:id/reply',
    preHandler: requireRole('orchestrator'),
    handler: replyToRequest,
  },
  {
    method: 'POST',
    url: '/requests/:id/close',
    preHandler: requireRole('orchestrator'),
    handler: closeRequest,
  },
  {
    method: 'POST',
    url: '/requests/:id/reopen',
    preHandler: requireRole('orchestrator'),
    handler: reopenRequest,
  },
];

/**
 * Requests for the orchestrator, and its replies.
 *
 * @param {FastifyInstance} app - The /api/v1 scope
 * @param {RouteContext} ctx - The route context
 * @returns {Promise<void>}
 */
export const registerRequestRoutes = async (app, ctx) => {
  mountRoutes(app, ctx, ROUTES);
};
