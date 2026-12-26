import { createNodeFiles } from './files/primary.mjs';
import { createDropDelivery } from './files/queue.mjs';
import { createNodeMonitor } from './health.mjs';
import { isLoopbackHost } from './primary.mjs';
import { getRemoteQueue } from './queue.mjs';
import { registerClusterRoutes } from './routes.mjs';
import { createSatelliteAgent } from './satellite.mjs';
import { createTunnelHub } from './tunnel/hub.mjs';

/** @import { TunnelHubOptions } from './types.d.ts' */
/** @import { FastifyInstance } from 'fastify' */
/** @import { IncomingMessage } from 'node:http' */
/** @import { Duplex } from 'node:stream' */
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
 * Accepts node tunnels on the TCP listener. Any other upgrade is refused:
 * nothing else in Vespiary speaks WebSocket.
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

  /**
   * Hands a tunnel upgrade to the hub and refuses any other.
   *
   * @param {IncomingMessage} req - The upgrade request
   * @param {Duplex} socket - The raw connection
   * @param {Buffer} head - Bytes read past the headers
   * @returns {void}
   */
  const onUpgrade = (req, socket, head) => {
    // Node takes its own listener off an upgraded socket, and an error nobody
    // listens for ends the process.
    socket.on('error', () => socket.destroy());

    if (req.url?.split('?', 1)[0] !== hub.path) {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');

      return;
    }

    void hub.handleUpgrade(req, socket, head);
  };

  app.server.on('upgrade', onUpgrade);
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
