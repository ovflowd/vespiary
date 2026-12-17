import { invalid } from '#core/errors.mjs';

import { createRemoteQueueClient } from './remote-queue.mjs';
import { createTunnelClient } from './tunnel-client.mjs';

/**
 * @import {
 *   QueueService,
 *   SamplesService,
 *   UsageService,
 * } from '#services/types.d.ts'
 */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { RemoteQueueClient } from './types.d.ts' */

/** @type {WeakMap<ModuleContext['config'], RemoteQueueClient>} */
const clients = new WeakMap();

/**
 * The primary's queue for a satellite (one client per bootstrap config).
 *
 * @param {Pick<ModuleContext, 'config'>} ctx - The bootstrap configuration
 * @returns {RemoteQueueClient | null} The client, or null on standalone and
 * member nodes
 */
export const getRemoteQueue = ctx => {
  const { cluster } = ctx.config;

  if (cluster.mode !== 'satellite') {
    return null;
  }

  const known = clients.get(ctx.config);

  if (known) {
    return known;
  }

  if (!cluster.primaryUrl || !cluster.nodeToken) {
    throw invalid(
      'cluster.mode satellite needs cluster.primaryUrl and cluster.nodeToken'
    );
  }

  const tunnel =
    cluster.transport === 'tunnel'
      ? createTunnelClient({
          primaryUrl: cluster.primaryUrl,
          token: cluster.nodeToken,
        })
      : null;
  const client = createRemoteQueueClient({
    primaryUrl: cluster.primaryUrl,
    token: cluster.nodeToken,
    tunnel,
  });

  clients.set(ctx.config, client);

  return client;
};

/**
 * The queue the executor leases from: the shared store on standalone and
 * member nodes, the primary (over its tunnel or HTTPS) on a satellite. Both
 * expose lease/heartbeat/markRunning/complete/fail/leasedBy with the same
 * fencing semantics.
 *
 * @param {Pick<ModuleContext, 'config' | 'services'>} ctx - Config and
 * services
 * @returns {QueueService | RemoteQueueClient} The queue
 */
export const getQueue = ctx => getRemoteQueue(ctx) ?? ctx.services.queue;

/**
 * Where usage rows go: the primary for satellites (so the dashboard's totals
 * cover the whole cluster), else local.
 *
 * @param {Pick<ModuleContext, 'config' | 'services'>} ctx - Config and
 * services
 * @returns {{ record: UsageService['record'] }} The usage recorder
 */
export const getUsage = ctx => getRemoteQueue(ctx)?.usage ?? ctx.services.usage;

/**
 * Where resource samples go: the primary for satellites, else local.
 *
 * @param {Pick<ModuleContext, 'config' | 'services'>} ctx - Config and
 * services
 * @returns {{ record: SamplesService['record'] }} The samples recorder
 */
export const getSamples = ctx =>
  getRemoteQueue(ctx)?.samples ?? ctx.services.samples;
