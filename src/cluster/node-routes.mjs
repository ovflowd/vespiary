import { requireRead } from '#api/auth/guard.mjs';
import { idParams, validate } from '#api/helpers.mjs';
import { unavailable } from '#core/errors.mjs';

import { createNodeOps } from './node-ops.mjs';
import { getTunnelHub } from './tunnel-hub.mjs';

/** @import { FastifyRequest } from 'fastify' */
/** @import { RouteSpec } from '#api/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */

/**
 * Asks a node how it is, live: this node answers itself, a satellite over
 * its tunnel. Fails with E_UNAVAILABLE when the satellite has no tunnel here.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<Record<string, unknown>>} The tunnel, the round trip, the
 * node's health and its own status
 */
const liveNode = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');

  await ctx.services.nodes.get(id);

  const started = performance.now();

  if (id === ctx.nodeId) {
    const ops = createNodeOps(ctx);
    const health = await ops.health({});
    const status = await ops.status({});

    return { nodeId: id, via: 'local', tunnel: null, rttMs: 0, health, status };
  }

  const hub = getTunnelHub(ctx);

  if (!hub) {
    throw unavailable('this node holds no tunnels: ask the primary');
  }

  const tunnel = hub.info(id);
  const health = await hub.call(id, 'health');
  const rttMs = Math.round(performance.now() - started);
  const status = await hub.call(id, 'status');

  return { nodeId: id, via: 'tunnel', tunnel, rttMs, health, status };
};

/**
 * Routes the primary serves about its nodes through their tunnels.
 *
 * @returns {RouteSpec<ModuleContext>[]} The routes
 */
export const nodeRoutes = () => [
  {
    method: 'GET',
    url: '/nodes/:id/live',
    preHandler: requireRead(),
    handler: liveNode,
  },
];
