import { requireAdmin, requireRead } from '#api/auth/guard.mjs';
import { idParams, validate } from '#api/helpers.mjs';
import { conflict, unavailable } from '#core/errors.mjs';

import { createNodeOps } from './node-ops.mjs';
import { getRemoteQueue } from './queue.mjs';
import { bareUrl } from './tunnel-client-state.mjs';
import { getTunnelHub } from './tunnel-hub.mjs';

/** @import { FastifyRequest } from 'fastify' */
/** @import { RouteSpec } from '#api/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { HubTunnelView } from './types.d.ts' */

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
 * What this node holds of a satellite's tunnel: its state, round trips,
 * disconnects, traffic and calls since this daemon started.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<HubTunnelView>} The tunnel's view
 */
const nodeTunnel = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const node = await ctx.services.nodes.get(id);
  const hub = getTunnelHub(ctx);

  if (!hub) {
    throw unavailable(
      'this node holds no tunnels: ask the primary, or GET /cluster/tunnel for its own'
    );
  }

  if (node.role !== 'satellite') {
    throw conflict(
      `${node.name} is a ${node.role}, and only satellites keep a tunnel`
    );
  }

  return hub.stats(id);
};

/**
 * A satellite's own view of its tunnel to the primary, or `https` when it
 * polls instead.
 *
 * @param {ModuleContext} ctx - The module context
 * @returns {Promise<Record<string, unknown>>} The view
 */
const ownTunnel = async ctx => {
  const client = getRemoteQueue(ctx);

  if (!client) {
    throw conflict(
      'this node is no satellite: GET /nodes/:id/tunnel shows a satellite’s tunnel here'
    );
  }

  if (!client.tunnel) {
    return { transport: 'https', primary: bareUrl(client.baseUrl) };
  }

  return { transport: 'tunnel', ...client.tunnel.stats() };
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
  {
    method: 'GET',
    url: '/nodes/:id/tunnel',
    preHandler: requireAdmin(),
    handler: nodeTunnel,
  },
  {
    method: 'GET',
    url: '/cluster/tunnel',
    preHandler: requireAdmin(),
    handler: ownTunnel,
  },
];
