import { invalid } from "../core/errors.js";
import { createRemoteQueueClient } from "./remote-queue.js";

/** @import { ModuleContext } from '../modules.js' */
/** @import { RemoteQueueClient } from './remote-queue.js' */
/** @import { QueueService } from '../services/queue.js' */

/** @type {WeakMap<ModuleContext['config'], RemoteQueueClient>} */
const clients = new WeakMap();

/**
 * The primary's queue for a satellite (one client per bootstrap config), or null on standalone/member nodes.
 * @param {Pick<ModuleContext, 'config'>} ctx
 * @returns {RemoteQueueClient | null}
 */
export function getRemoteQueue(ctx) {
  const { cluster } = ctx.config;
  if (cluster.mode !== "satellite") return null;
  let client = clients.get(ctx.config);
  if (!client) {
    if (!cluster.primaryUrl || !cluster.nodeToken) {
      throw invalid("cluster.mode satellite needs cluster.primaryUrl and cluster.nodeToken");
    }
    client = createRemoteQueueClient({ primaryUrl: cluster.primaryUrl, token: cluster.nodeToken });
    clients.set(ctx.config, client);
  }
  return client;
}

/**
 * The queue the executor leases from: the shared store on standalone/member nodes, the primary over HTTPS on a
 * satellite. Both expose lease/heartbeat/markRunning/complete/fail/leasedBy with the same fencing semantics.
 * @param {Pick<ModuleContext, 'config' | 'services'>} ctx
 * @returns {QueueService | RemoteQueueClient}
 */
export function getQueue(ctx) {
  return getRemoteQueue(ctx) ?? ctx.services.queue;
}

/**
 * Where usage rows go: the primary for satellites (so the dashboard's totals cover the whole cluster), else local.
 * @param {Pick<ModuleContext, 'config' | 'services'>} ctx
 * @returns {{ record: import('../services/usage.js').UsageService['record'] }}
 */
export function getUsage(ctx) {
  return getRemoteQueue(ctx)?.usage ?? ctx.services.usage;
}

/**
 * @param {Pick<ModuleContext, 'config' | 'services'>} ctx
 * @returns {{ record: import('../services/samples.js').SamplesService['record'] }}
 */
export function getSamples(ctx) {
  return getRemoteQueue(ctx)?.samples ?? ctx.services.samples;
}
