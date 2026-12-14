import { createNodeMonitor } from "./health.js";
import { isLoopbackHost } from "./primary.js";
import { getRemoteQueue } from "./queue.js";
import { registerClusterRoutes } from "./routes.js";
import { createSatelliteAgent } from "./satellite.js";

export { createLeaderElector } from "./leader.js";
export { getQueue, getRemoteQueue, getSamples, getUsage } from "./queue.js";
export { prepareJoin } from "./join.js";

/**
 * @typedef {object} ClusterModuleOptions
 * @property {{ intervalMs?: number, staleAfterMs?: number }} [monitor]
 * @property {{ intervalMs?: number, retryMinMs?: number, retryMaxMs?: number }} [satellite]
 */

/**
 * Cluster module, on every node. Standalone/member: serves the satellite API and, while leader, watches for nodes that
 * stopped heartbeating. Satellite: keeps this node joined to its primary.
 * @param {ClusterModuleOptions} [options]
 * @returns {import('../modules.js').Module}
 */
export function createModule(options = {}) {
  /** @type {{ stop: () => void | Promise<void> } | null} */
  let worker = null;

  return {
    name: "cluster",

    async start(ctx) {
      const client = getRemoteQueue(ctx);
      if (client) {
        const primary = new URL(client.baseUrl);
        if (primary.protocol === "http:" && !isLoopbackHost(primary.hostname)) {
          ctx.log.warn({ primary: primary.origin }, "the node token is sent to the primary over plain http");
        }
        const agent = createSatelliteAgent(ctx, { client, ...options.satellite });
        agent.start();
        worker = agent;
        return;
      }
      const monitor = createNodeMonitor(ctx, options.monitor);
      monitor.start();
      worker = monitor;
    },

    async stop() {
      const current = worker;
      worker = null;
      await current?.stop();
    },

    async routes(app, ctx) {
      await registerClusterRoutes(app, ctx);
    },
  };
}
