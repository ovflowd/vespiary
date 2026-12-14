import { createNodeMonitor } from './health.mjs';
import { isLoopbackHost } from './primary.mjs';
import { getRemoteQueue } from './queue.mjs';
import { registerClusterRoutes } from './routes.mjs';
import { createSatelliteAgent } from './satellite.mjs';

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
 * Cluster module, on every node. Standalone/member: serves the satellite API
 * and, while leader, watches for nodes that stopped heartbeating. Satellite:
 * keeps this node joined to its primary.
 *
 * @param {ClusterModuleOptions} [options] - Monitor and satellite timings
 * @returns {Module} The cluster module
 */
export const createClusterModule = (options = {}) => {
  /** @type {Worker | null} */
  let worker = null;

  return {
    name: 'cluster',

    /**
     * Starts the satellite agent, or the node monitor on other nodes.
     *
     * @param {ModuleContext} ctx - The module context
     * @returns {Promise<void>}
     */
    async start(ctx) {
      const client = getRemoteQueue(ctx);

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

      const monitor = createNodeMonitor(ctx, options.monitor);

      monitor.start();
      worker = monitor;
    },

    /**
     * Stops whichever worker runs.
     *
     * @returns {Promise<void>}
     */
    async stop() {
      const current = worker;

      worker = null;
      await current?.stop();
    },

    routes: registerClusterRoutes,
  };
};
