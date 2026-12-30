import { z } from 'zod';

import { askerOf } from '#access/principal.mjs';
import { forbidden } from '#core/errors.mjs';
import { notifyMentions } from '#messaging/mentions.mjs';
import { assertRequestClaim } from '#orchestrator/request-claim.mjs';
import { idCursor } from '#services/input-schemas.mjs';
import { requestGroup } from '#services/request-query.mjs';
import {
  postSchema,
  replyProjectSchema,
  requestTextSchema,
} from '#services/requests.mjs';

import { audit } from '../audit.mjs';
import { actorOf, authOf, sessionPerson } from '../auth/caller.mjs';
import {
  callerRef,
  jobFor,
  requireAction,
  requireRead,
  requireEverywhere,
  requestView,
} from '../auth/guard.mjs';
import { isPerson } from '../auth/rights.mjs';
import {
  assertSeesDm,
  dmReaderOf,
  readScope,
  requestPosterOf,
  visibleRequest,
} from '../auth/scope/visibility.mjs';
import { mountRoutes } from '../mount-routes.mjs';
import { idParams, validate } from '../validation.mjs';

/** @import { HumanRequest } from '#services/request-types.d.ts' */
/**
 * @typedef {{
 * requests: HumanRequest[],
 * total: number,
 * groups: { waiting: number, human: number, agent: number, answered: number, closed: number }
 * }} RequestPage
 */

/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import { RouteContext, RouteSpec } from '../types.d.ts' */

export const listQuery = z.object({
  group: requestGroup.optional(),
  status: z.enum(['open', 'closed']).optional(),
  offset: z.coerce.number().int().min(0).max(2147483647).optional(),
  before: idCursor.optional(),
  limit: z.coerce.number().int().min(1).max(1000).optional(),
});

export const postBody = postSchema.pick({
  kind: true,
  options: true,
  timeoutSec: true,
  title: true,
  text: true,
  priority: true,
  sessionId: true,
});

export const cleanupBody = z.strictObject({});

export const replyBody = z.strictObject({
  text: requestTextSchema,
  close: z.boolean().optional(),
  projectId: replyProjectSchema,
});

/**
 * Requests by status, newest first, paged with `before` and `limit`; the
 * caller's own only, when it is limited to some projects.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<RequestPage>}
 * The page with totals for the request inbox filters.
 */
const listRequests = async (ctx, request) => {
  const query = validate(listQuery, request.query, 'query');
  const auth = authOf(request);
  const filters = {
    ...query,
    personId: requestPosterOf(auth),
    dmReader: dmReaderOf(auth),
  };
  const scope = await readScope(ctx.services, auth);
  const requests = await ctx.services.requests.list(filters, scope);
  const total = await ctx.services.requests.count(filters);
  const groups = await ctx.services.requests.countGroups(
    filters.personId,
    filters.dmReader
  );
  return {
    requests: requests.map(item => requestView(auth, item)),
    total,
    groups,
  };
};

/**
 * Reads one request with its replies.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The request
 */
const getRequest = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const auth = authOf(request);
  const found = await visibleRequest(ctx.services, auth, id);

  return requestView(auth, found);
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
  if (
    ['approval', 'blocker'].includes(body.kind) &&
    !['admin', 'agent', 'orchestrator'].includes(auth.role)
  ) {
    throw forbidden('this role cannot request approval or raise priority');
  }
  const nonOwner = isPerson(auth) && auth.role !== 'admin';
  const capped = auth.role === 'agent' || nonOwner;
  const created = await ctx.services.requests.post({
    ...body,
    priority: capped ? Math.min(body.priority, 0) : body.priority,
    sessionId: nonOwner ? null : body.sessionId,
    source: auth.via === 'web' ? 'web' : 'cli',
    personId: auth.personId ?? null,
    fromLabel: auth.actor,
    accountRef: callerRef(auth),
    jobId: jobFor(auth, undefined),
    requesterId: askerOf(auth),
    // What an owner's program posts can be somebody else's words.
    fromOwner: auth.role === 'admin' && !isPerson(auth),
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
  await assertSeesDm(ctx.services, authOf(request), id);
  await assertRequestClaim(ctx.services, ctx.clock, authOf(request), id);
  const created = await ctx.services.requests.reply(id, body.text, {
    ...actorOf(request),
    close: body.close,
    projectId: body.projectId,
    agentOnly: authOf(request).role !== 'admin',
    present: sessionPerson(authOf(request)) !== null,
  });

  await audit(ctx.services, request, {
    action: 'request.reply',
    target: id,
    data: { close: Boolean(body.close) },
  });

  await notifyMentions(ctx, body.text, authOf(request).personId);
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
  await assertSeesDm(ctx.services, authOf(request), id);
  await assertRequestClaim(ctx.services, ctx.clock, authOf(request), id);
  const closed = await ctx.services.requests.close(id, {
    ...actorOf(request),
    agentOnly: authOf(request).role !== 'admin',
  });

  await audit(ctx.services, request, { action: 'request.close', target: id });

  return requestView(authOf(request), closed);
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
  await assertSeesDm(ctx.services, authOf(request), id);
  await assertRequestClaim(ctx.services, ctx.clock, authOf(request), id);
  const reopened = await ctx.services.requests.reopen(id, actorOf(request));

  await audit(ctx.services, request, { action: 'request.reopen', target: id });

  return requestView(authOf(request), reopened);
};

/**
 * Close only threads whose jobs have already ended.
 * @param {RouteContext} ctx - Services
 * @param {FastifyRequest} request - Caller
 * @returns {Promise<{ closed: number }>}
 * The number of threads closed by this request.
 */
const closeObsolete = async (ctx, request) => {
  validate(cleanupBody, request.body, 'body');
  const closed = await ctx.services.requests.closeObsolete();
  await audit(ctx.services, request, {
    action: 'request.close_obsolete',
    data: { closed },
  });
  return { closed };
};

/** @type {RouteSpec[]} */
const ROUTES = [
  {
    method: 'POST',
    url: '/requests/close-obsolete',
    preHandler: requireEverywhere('manage', 'orchestrator'),
    handler: closeObsolete,
  },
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
    preHandler: requireEverywhere('manage', 'orchestrator'),
    handler: replyToRequest,
  },
  {
    method: 'POST',
    url: '/requests/:id/close',
    preHandler: requireEverywhere('manage', 'orchestrator'),
    handler: closeRequest,
  },
  {
    method: 'POST',
    url: '/requests/:id/reopen',
    preHandler: requireEverywhere('manage', 'orchestrator'),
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
