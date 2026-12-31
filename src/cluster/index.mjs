import { ownBuild } from '#core/build.mjs';
import { withTimeout } from '#core/schedule.mjs';

import { RECORD_STOP_MS } from './constants.mjs';
import { createNodeFiles } from './files/primary.mjs';
import { createDropDelivery } from './files/queue.mjs';
import { dropCopy } from './follow-copy.mjs';
import { createNodeMonitor } from './health.mjs';
import { isLoopbackHost } from './primary.mjs';
import { getRecords, getRemoteQueue } from './queue.mjs';
import { registerClusterRoutes } from './routes.mjs';
import { createSatelliteAgent } from './satellite.mjs';
import { createTunnelHub } from './tunnel/hub.mjs';

/** @import { TunnelHubOptions } from './types.d.ts' */
/** @import { FastifyInstance } from 'fastify' */
/** @import { Module, ModuleContext } from '#src/types.d.ts' */
/**
 * @import {
 *   ClusterModuleOptions,
 *   RemoteQueueClient,
 *   Worker,
 * } from './types.d.ts'
 */

/**
 * Warns when the node token would travel to the primary in clear text.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {RemoteQueueClient} client - The primary's client
 * @returns {void}
 */
const warnIfInsecure = (ctx, client) => {
  const primary = new URL(client.baseUrl);

  if (primary.protocol === 'http:' && !isLoopbackHost(primary.hostname)) {
    ctx.log.warn(
      { primary: primary.origin },
      'the node token is sent to the primary over plain http'
    );
  }
};

/**
 * Accepts node tunnels on the TCP listener.
 *
 * @param {FastifyInstance} app - The root Fastify instance
 * @param {ModuleContext} ctx - The module context
 * @param {ClusterModuleOptions['tunnel']} [timings] - The hub's timings
 * @returns {Promise<void>}
 */
const mountTunnelHub = async (app, ctx, timings) => {
  if (ctx.config.cluster.mode === 'satellite') {
    return;
  }

  /** @type {TunnelHubOptions['inject']} */
  const inject = request => app.inject(request);
  await ctx.services.tunnelSessions.recover();
  const hub = createTunnelHub(ctx, { ...timings, inject });

  app.upgrades.set(hub.path, hub.handleUpgrade);
  app.addHook('preClose', async () => {
    await hub.close();
  });
};

/**
 * Cluster module, on every node. Standalone/member: serves the satellite API
 * and the node tunnels and, while leader, watches for nodes that stopped
 * heartbeating. Satellite: keeps this node joined to its primary.
 *
 * @param {ClusterModuleOptions} [options] - Monitor and satellite timings
 * @returns {Module} The cluster module
 */
export const createClusterModule = (options = {}) => {
  /** @type {Worker | null} */
  let worker = null;
  /** @type {ReturnType<typeof createDropDelivery> | null} */
  let delivery = null;
  /** @type {ReturnType<typeof getRecords>} */
  let records = null;

  return {
    name: 'cluster',

    /**
     * Starts the satellite agent, or the node monitor and the delivery of
     * queued drops on other nodes.
     *
     * @param {ModuleContext} ctx - The module context
     * @returns {Promise<void>}
     */
    async start(ctx) {
      // Now rather than on first use: the files can be replaced under a
      // running daemon, and the id would then be that of code it does not run.
      void ownBuild();

      const client = getRemoteQueue(ctx);
      records = getRecords(ctx);
      records?.start(ctx.log.child({ component: 'records' }));

      if (client) {
        warnIfInsecure(ctx, client);

        const agent = createSatelliteAgent(ctx, {
          client,
          ...options.satellite,
        });

        agent.start();
        worker = agent;

        return;
      }

      // Left from when this node had a primary.
      await dropCopy(ctx);

      const monitor = createNodeMonitor(ctx, options.monitor);

      monitor.start();
      worker = monitor;

      const files = createNodeFiles(ctx);

      delivery = createDropDelivery(ctx, entry => files.deliver(entry));
      delivery.start();
    },

    /**
     * Stops whichever worker runs.
     *
     * @returns {Promise<void>}
     */
    async stop() {
      const current = worker;

      worker = null;
      // Before the tunnel closes. What records has stopped already.
      if (records) {
        await withTimeout(records.stop(), RECORD_STOP_MS);
        records = null;
      }
      await delivery?.stop();
      delivery = null;
      await current?.stop();
    },

    routes: registerClusterRoutes,

    /**
     * Mounts the tunnel hub on the TCP listener.
     *
     * @param {FastifyInstance} app - The root Fastify instance
     * @param {ModuleContext} ctx - The module context
     * @returns {Promise<void>}
     */
    rootRoutes: (app, ctx) => mountTunnelHub(app, ctx, options.tunnel),
  };
};
