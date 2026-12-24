import { z } from 'zod';

import { assertConfirmed, isAsked } from '#access/sensitive.mjs';
import { unauthenticated } from '#core/errors.mjs';
import { MAX_JOB_SEARCH } from '#services/constants.mjs';
import { parseInput } from '#services/utils.mjs';

import { askerOf } from './auth/rights.mjs';
import { MAX_ID_LENGTH, MAX_SAMPLES } from './constants.mjs';

/**
 * @import {
 *   FastifyInstance,
 *   FastifyReply,
 *   FastifyRequest,
 *   RouteHandlerMethod,
 * } from 'fastify'
 */
/** @import { VespiaryError } from '#core/errors.mjs' */
/** @import { Services } from '#services/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { AuditEntry, Auth, RouteSpec } from './types.d.ts' */

/** @typedef {(request: FastifyRequest) => Promise<void>} PreHandler */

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
 * The person at the dashboard, for what only they can decide. A token of theirs
 * acts for them without them being there.
 *
 * @param {Auth | null | undefined} auth - The caller
 * @returns {string | null} Their id, or null for any other caller
 */
export const sessionPerson = auth =>
  auth?.via === 'web' ? (auth.personId ?? null) : null;

/**
 * The `{ by }` actor passed to service mutations.
 *
 * @param {FastifyRequest} request - The request
 * @returns {{ by: string, principal:string, personId?:string|null, tokenId?: string }}
 * The caller's actor label, who asks, whom it acts as and its token
 */
export const actorOf = request => {
  const auth = authOf(request);
  return {
    by: auth.actor,
    personId: auth.personId,
    tokenId: auth.tokenId,
    principal: askerOf(auth),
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
  const { actor, via, personId, tokenId } = authOf(request);

  await services.audit.record({
    actor,
    actorPersonId: personId,
    tokenId,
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
 * The check of a route on the list of sensitive actions. It runs at the start
 * of the handler: after the route's guard, once the body is read, and before
 * anything has happened, so the dashboard can still ask for the passkey. A
 * route's `preHandler` runs before the body is read (`registerGuards`), where
 * the action could not be worked out.
 *
 * @template C
 * @param {NonNullable<RouteSpec<C>['sensitive']>} sensitive - Its lines and
 * what a request would do
 * @param {C} ctx - The context its action is worked out with
 * @returns {PreHandler} Asks for a fresh passkey when the request does
 * something on the list
 */
const confirmation =
  ({ lines, action }, ctx) =>
  async request => {
    // A route anybody may call, such as registering a passkey, has no caller.
    if (request.auth && !isAsked(request.auth, lines)) {
      return;
    }

    const wanted = await action?.(ctx, request);

    if (wanted) {
      await assertConfirmed(
        /** @type {ModuleContext} */ (/** @type {unknown} */ (ctx)),
        authOf(request),
        wanted
      );
    }
  };

/**
 * Registers routes whose handlers take the route context first. A route on
 * the list of sensitive actions also names its lines in its `config`, for the
 * test that every route for owners names one.
 *
 * @template C
 * @param {FastifyInstance} app - The Fastify instance (or plugin scope)
 * @param {C} ctx - The context every handler receives
 * @param {RouteSpec<C>[]} routes - The routes to register
 * @returns {void}
 */
export const mountRoutes = (app, ctx, routes) => {
  for (const route of routes) {
    const { handler, sensitive, ...options } = route;
    const bound = bindContext(handler, ctx);

    if (!sensitive) {
      app.route({ ...options, handler: bound });
      continue;
    }

    const confirmed = confirmation(sensitive, ctx);
    /** @type {Record<string, unknown>} */
    const config = { ...options.config, sensitive: sensitive.lines };

    app.route({
      ...options,
      config,

      /**
       * Asks for the confirmation first, then answers.
       *
       * @param {FastifyRequest} request - The request
       * @param {FastifyReply} reply - The reply
       * @returns {Promise<unknown>} What the route's handler returns
       */
      async handler(request, reply) {
        await confirmed(request);

        return bound.call(this, request, reply);
      },
    });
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
