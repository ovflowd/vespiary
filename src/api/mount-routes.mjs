import { assertNoToken } from '#access/no-token.mjs';
import { assertConfirmed, isAsked } from '#access/sensitive.mjs';

import { authOf } from './auth/caller.mjs';

/**
 * @import {
 *   FastifyInstance,
 *   FastifyReply,
 *   FastifyRequest,
 *   RouteHandlerMethod,
 * } from 'fastify'
 */
/** @import { SensitiveLine } from '#access/sensitive.mjs' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { RouteSpec } from './types.d.ts' */

/** @typedef {(request: FastifyRequest) => Promise<void>} PreHandler */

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
 * Tells the token guard that a full-power token, which nothing asks, takes a
 * sensitive action. By the route's lines alone: working out the action would
 * check the request's body before its handler does.
 *
 * @template C
 * @param {C} ctx - Holds the services
 * @param {FastifyRequest['auth']} auth - The caller, if any
 * @param {readonly SensitiveLine[]} lines - The lines the route names
 * @returns {Promise<void>}
 */
const watch = async (ctx, auth, lines) => {
  if (auth?.via !== 'token') {
    return;
  }

  const context = /** @type {ModuleContext} */ (/** @type {unknown} */ (ctx));

  for (const line of lines) {
    await context.services.tokenGuard.sensitive(auth, { line });
  }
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
      await watch(ctx, request.auth, lines);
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
 * A route no token may call, whatever it asks for. The refusal comes before
 * the route's own guard, so before its body is read and before anybody works
 * out what the request would give.
 *
 * @template {{ preHandler?: PreHandler, config?: Record<string, unknown> }} T
 * @param {T} options - The route
 * @returns {T} The route, refusing tokens and marked as doing so
 */
const inPersonOnly = options => {
  const { preHandler, config } = options;

  return {
    ...options,
    config: { ...config, noToken: true },

    /**
     * Refuses a token, then asks the route's guard.
     *
     * @param {FastifyRequest} request - The request
     * @returns {Promise<void>}
     */
    async preHandler(request) {
      assertNoToken(request.auth);
      await preHandler?.(request);
    },
  };
};

/**
 * Registers routes whose handlers take the route context first. A route on
 * the list of sensitive actions also names its lines in its `config`, for the
 * test that every route for owners names one. One marked `noToken` changes
 * who the people are or how they sign in.
 *
 * @template C
 * @param {FastifyInstance} app - The Fastify instance (or plugin scope)
 * @param {C} ctx - The context every handler receives
 * @param {RouteSpec<C>[]} routes - The routes to register
 * @returns {void}
 */
export const mountRoutes = (app, ctx, routes) => {
  for (const route of routes) {
    const { handler, sensitive, noToken, ...spec } = route;
    const options = noToken ? inPersonOnly(spec) : spec;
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
