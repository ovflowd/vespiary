/**
 * @import {
 *   FastifyInstance,
 *   RouteHandlerMethod,
 * } from 'fastify'
 */
/** @import { RouteSpec } from './types.d.ts' */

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
