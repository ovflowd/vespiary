import { z } from 'zod';

import { unauthenticated } from '#core/errors.mjs';
import { MAX_JOB_SEARCH } from '#services/constants.mjs';
import { parseInput } from '#services/utils.mjs';

import { MAX_ID_LENGTH, MAX_SAMPLES } from './constants.mjs';

/**
 * @import {
 *   FastifyInstance,
 *   FastifyRequest,
 *   RouteHandlerMethod,
 * } from 'fastify'
 */
/** @import { VespiaryError } from '#core/errors.mjs' */
/** @import { Services } from '#services/types.d.ts' */
/** @import { AuditEntry, Auth, RouteSpec } from './types.d.ts' */

const TRUTHY_FLAG = /^(1|true|yes)$/i;

/**
 * zod-validates a request part and throws E_INVALID (400) with the issues.
 *
 * @template {z.ZodType} S
 * @param {S} schema - The schema to parse with
 * @param {unknown} value - The request part; missing reads as `{}`
 * @param {string} [what] - The part's name for the error message
 * @returns {z.output<S>} The parsed value
 */
export const validate = (schema, value, what = 'request') =>
  parseInput(schema, value ?? {}, what);

/**
 * The caller of a request that must be authenticated.
 *
 * @param {FastifyRequest} request - The request
 * @returns {Auth} Who is calling
 * @throws {VespiaryError} `E_UNAUTHENTICATED`
 * when nobody is
 */
export const authOf = request => {
  if (!request.auth) {
    throw unauthenticated('authentication required');
  }

  return request.auth;
};

/**
 * The `{ by }` actor passed to service mutations.
 *
 * @param {FastifyRequest} request - The request
 * @returns {{ by: string, principal:string, personId?:string|null }} The caller's actor label
 */
export const actorOf = request => {
  const auth = authOf(request);
  return {
    by: auth.actor,
    personId: auth.personId,
    principal: auth.personId ?? auth.principal ?? auth.actor,
  };
};

/**
 * Who a token the caller creates belongs to, so it ends with them. One made
 * through another token belongs to that token's owner, else to the token.
 *
 * @param {FastifyRequest} request - The request
 * @returns {string} The person's id, `cli`, or the calling token's id
 */
export const tokenOwnerOf = request => {
  const auth = authOf(request);

  return auth.personId ?? auth.ownerId ?? auth.principal ?? auth.actor;
};

/**
 * Records an audit row for a mutation made through the API.
 *
 * @param {Services} services - The service layer
 * @param {FastifyRequest} request - The request that made the change
 * @param {AuditEntry} entry - The action, its target and details
 * @returns {Promise<void>}
 */
export const audit = async (services, request, entry) => {
  const { actor, via, personId } = authOf(request);

  await services.audit.record({
    actor,
    actorPersonId: personId,
    via,
    action: entry.action,
    target: entry.target ?? null,
    data: entry.data,
  });
};

/**
 * Turns a context-first handler into a Fastify handler.
 *
 * @template C
 * @param {RouteSpec<C>['handler']} handler - The context-first handler
 * @param {C} ctx - The context to pass
 * @returns {RouteHandlerMethod} The Fastify handler
 */
const bindContext = (handler, ctx) =>
  function contextHandler(request, reply) {
    return handler(ctx, request, reply);
  };

/**
 * Registers routes whose handlers take the route context first.
 *
 * @template C
 * @param {FastifyInstance} app - The Fastify instance (or plugin scope)
 * @param {C} ctx - The context every handler receives
 * @param {RouteSpec<C>[]} routes - The routes to register
 * @returns {void}
 */
export const mountRoutes = (app, ctx, routes) => {
  for (const { handler, ...options } of routes) {
    app.route({ ...options, handler: bindContext(handler, ctx) });
  }
};

export const idParams = z.strictObject({
  id: z.string().min(1).max(MAX_ID_LENGTH),
});

/** Query-string boolean: `1`, `true`, `yes` (anything else false). */
export const queryFlag = z
  .union([z.string(), z.boolean()])
  .optional()
  .transform(
    value =>
      value === true || (typeof value === 'string' && TRUTHY_FLAG.test(value))
  );

/** Comma-separated (or repeated) query values. */
export const queryList = z
  .union([z.string(), z.array(z.string())])
  .optional()
  .transform(value =>
    value === undefined
      ? undefined
      : [value]
          .flat()
          .flatMap(item => item.split(','))
          .map(item => item.trim())
          .filter(Boolean)
  );

/**
 * Text a job's title, prompt, id or branch contains, as `?q`; blank searches
 * nothing.
 */
export const jobSearchQuery = z.string().trim().max(MAX_JOB_SEARCH).optional();

/** `?since` and `?limit` for the time series of samples. */
export const samplesQuery = z.object({
  since: z.coerce.number().int().min(0).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_SAMPLES).optional(),
});

const batchHeader = z
  .string()
  .regex(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\/[1-9]\d{0,7}$/);
/** Client correlation only. Each successful audit target identifies the actual
 * record changed, even when a batch stops partway through.
 * @param {FastifyRequest} request - Individual authorized command */
export function batchAudit(request) {
  const parsed = batchHeader.safeParse(request.headers?.['x-vespiary-batch']);
  if (!parsed.success) {
    return undefined;
  }
  const [id, count] = parsed.data.split('/');
  return { id, requested: Number(count) };
}
