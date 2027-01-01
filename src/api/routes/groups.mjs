import { assertConfirmed } from '#access/sensitive.mjs';
import { createGroupSchema } from '#services/groups.mjs';

import { audit } from '../audit.mjs';
import { authOf } from '../auth/caller.mjs';
import { requireAdmin, requireWholeRead } from '../auth/guard.mjs';
import { mountRoutes } from '../mount-routes.mjs';
import { groupAction } from '../sensitive-words.mjs';
import { idParams, validate } from '../validation.mjs';

/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import { SensitiveAction } from '#access/sensitive.mjs' */
/** @import { GroupCheck } from '#services/groups.mjs' */
/** @import { Auth, RouteContext, RouteSpec } from '../types.d.ts' */

/**
 * Making a group, for people to be put in.
 *
 * @param {RouteContext} _ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {SensitiveAction | null} The action
 */
const makesGroup = (_ctx, request) =>
  groupAction(null, validate(createGroupSchema, request.body, 'group'));

/**
 * The check inside a change of a group: what it gives whoever is in it needs
 * a fresh passkey.
 *
 * @param {RouteContext} ctx - The route context
 * @param {Auth} auth - The caller
 * @returns {GroupCheck} The check
 */
const confirmedChange = (ctx, auth) => (before, after, members) =>
  assertConfirmed(ctx, auth, groupAction(before, after, members));

/** @type {RouteSpec[]} */
const ROUTES = [
  {
    method: 'GET',
    url: '/groups',
    preHandler: requireWholeRead(),
    /**
     * Lists the groups.
     *
     * @param {RouteContext} ctx - The route context
     * @returns {Promise<{ groups: Awaited<ReturnType<RouteContext['services']['groups']['list']>> }>}
     * The groups
     */
    async handler(ctx) {
      const groups = await ctx.services.groups.list();

      return { groups };
    },
  },
  {
    method: 'POST',
    url: '/groups',
    noToken: true,
    preHandler: requireAdmin(),
    sensitive: { lines: ['access'], action: makesGroup },
    /**
     * Makes a group; the service validates the body.
     *
     * @param {RouteContext} ctx - The route context
     * @param {FastifyRequest} request - The request
     * @param {FastifyReply} reply - The reply
     * @returns {ReturnType<RouteContext['services']['groups']['create']>} The group (201)
     */
    async handler(ctx, request, reply) {
      const group = await ctx.services.groups.create(
        /** @type {any} */ (request.body ?? {})
      );

      await audit(ctx.services, request, {
        action: 'group.create',
        target: group.id,
        data: request.body,
      });
      reply.status(201);

      return group;
    },
  },
  {
    method: 'PATCH',
    url: '/groups/:id',
    noToken: true,
    preHandler: requireAdmin(),
    // Compared with the group as it is, inside the write.
    sensitive: { lines: ['access'] },
    /**
     * Changes a group; the service validates the body.
     *
     * @param {RouteContext} ctx - The route context
     * @param {FastifyRequest} request - The request
     * @returns {ReturnType<RouteContext['services']['groups']['update']>} The group
     */
    async handler(ctx, request) {
      const { id } = validate(idParams, request.params, 'params');
      const group = await ctx.services.groups.update(
        id,
        /** @type {any} */ (request.body ?? {}),
        { check: confirmedChange(ctx, authOf(request)) }
      );

      await audit(ctx.services, request, {
        action: 'group.update',
        target: group.id,
        data: { name: group.name, .../** @type {any} */ (request.body) },
      });

      return group;
    },
  },
  {
    method: 'DELETE',
    url: '/groups/:id',
    noToken: true,
    preHandler: requireAdmin(),
    /**
     * Deletes a group nobody is in, and audits it under its name.
     *
     * @param {RouteContext} ctx - The route context
     * @param {FastifyRequest} request - The request
     * @param {FastifyReply} reply - The reply
     */
    async handler(ctx, request, reply) {
      const { id } = validate(idParams, request.params, 'params');
      const group = await ctx.services.groups.remove(id);

      await audit(ctx.services, request, {
        action: 'group.delete',
        target: group.id,
        data: { name: group.name, permissions: group.permissions },
      });
      reply.status(204);
    },
  },
];

/**
 * Groups: names for what people may do.
 *
 * @param {FastifyInstance} app - The /api/v1 scope
 * @param {RouteContext} ctx - The route context
 * @returns {Promise<void>}
 */
export const registerGroupRoutes = async (app, ctx) => {
  mountRoutes(app, ctx, ROUTES);
};
