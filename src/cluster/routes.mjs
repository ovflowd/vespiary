import { mountRoutes } from '#api/helpers.mjs';

import { requireNode } from './binding.mjs';
import { joinRoutes } from './join-routes.mjs';
import { leaseRoutes } from './lease-routes.mjs';
import { nodeRoutes } from './node-routes.mjs';

/** @import { FastifyInstance } from 'fastify' */
/** @import { ModuleContext } from '#src/types.d.ts' */

/**
 * Satellite-facing routes (`node` role, only on standalone and member nodes),
 * a read-only cluster overview, and live calls to nodes over their tunnels.
 *
 * @param {FastifyInstance} app - The /api/v1 scope
 * @param {ModuleContext} ctx - The module context
 * @returns {Promise<void>}
 */
export const registerClusterRoutes = async (app, ctx) => {
  const node = requireNode(ctx.config);

  mountRoutes(app, ctx, [
    ...joinRoutes(node),
    ...leaseRoutes(node),
    ...nodeRoutes(),
  ]);
};
