import { requireAdmin, requireRead } from '#api/auth/guard.mjs';
import { dashboardBaseUrl } from '#api/auth/relying-party.mjs';
import { idParams, validate } from '#api/validation.mjs';
import { conflict, unavailable } from '#core/errors.mjs';

import { nodeHealth } from './health.mjs';
import { createNodeOps } from './node-ops.mjs';
import { getRemoteQueue } from './queue.mjs';
import { tunnelQuery } from './schemas.mjs';
import { bareUrl } from './tunnel/client-state.mjs';
import { tunnelUrl } from './tunnel/connect.mjs';
import { getTunnelHub } from './tunnel/hub.mjs';

/** @import { FastifyRequest } from 'fastify' */
/** @import { RouteSpec } from '#api/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { HubTunnelView, TunnelHub } from './types.d.ts' */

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
 * The local hub or a satellite's own tunnel, or `https` when it
 * polls instead.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {FastifyRequest} request - Supplies the join URL fallback
 * @returns {Promise<Record<string, unknown>>} The view
 */
const ownTunnel = async (ctx, request) => {
  const client = getRemoteQueue(ctx);

  if (!client) {
    const instance = await ctx.services.settings.get('instance');
    const dashboard = await ctx.services.settings.get('dashboard');
    const base = dashboardBaseUrl(request, {
      publicUrl: instance.publicUrl,
      origins: dashboard.origins,
      port: ctx.config.listen.port,
    });
    const nodes = await ctx.services.nodes.list();
    const now = ctx.clock.now();
    const hub = getTunnelHub(ctx);
    const summary = await hub?.summary();
    const satellites = nodes
      .filter(node => node.role === 'satellite')
      .map(node => ({
        id: node.id,
        name: node.name,
        health: nodeHealth(node, now),
        state: 'down',
        ...hub?.info(node.id),
        lastReconnect: hub?.lastReconnect(node.id) ?? null,
      }));
    return {
      transport: 'hub',
      url: bareUrl(tunnelUrl(base)),
      authentication: 'Bearer token bound to the joined node',
      connected: satellites.filter(node => node.connected).length,
      satellites,
      ...(summary ?? {
        trackedSince: null,
        listening: false,
        events: [],
        traffic: null,
      }),
    };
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
    url: '/cluster/tunnel/sessions',
    preHandler: requireAdmin(),
    /** List sessions for the local listener.
     * @param {ModuleContext} ctx - Module context
     * @param {FastifyRequest} request - Filters
     * @returns {ReturnType<TunnelHub['history']>} Session history
     */
    handler: (ctx, request) => {
      const hub = getTunnelHub(ctx);
      if (!hub) {
        throw unavailable('this node holds no tunnels');
      }
      return hub.history(validate(tunnelQuery, request.query, 'query'));
    },
  },
  {
    method: 'GET',
    url: '/cluster/tunnel',
    preHandler: requireAdmin(),
    handler: ownTunnel,
  },
];
