import { invalid } from '#core/errors.mjs';

import { RECORDS_PER_WRITE } from './constants.mjs';
import { createRecordBatch } from './record-batch.mjs';
import { saveRecords } from './record-save.mjs';
import { createRemoteQueueClient } from './remote-queue.mjs';
import { createTunnelClient } from './tunnel/client.mjs';

/**
 * @import {
 *   QueueService,
 *   SamplesService,
 * } from '#services/types.d.ts'
 */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { RecordBatch, RecordMessage, UsageRecorder } from './record-types.d.ts' */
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

/** @type {WeakMap<ModuleContext['services'], RecordBatch>} */
const localBatches = new WeakMap();

/** @typedef {Pick<ModuleContext, 'config' | 'services' | 'clock' | 'nodeId'>} RecordContext */

/**
 * @param {RecordContext} ctx - A node with the database at hand
 * @returns {RecordBatch} Its usage and samples, saved in batches
 */
const localBatch = ctx => {
  const { usage, samples } = ctx.services;
  /** @param {RecordMessage} message - The batch
   * @returns {Promise<unknown>} What was saved */
  const send = message => saveRecords(ctx, ctx.nodeId, message);
  /** @returns {number} The time, by the clock the context has */
  const now = () => ctx.clock.now();

  return createRecordBatch({
    send,
    direct: { usage: usage.record, samples: samples.record },
    now,
    // Each batch is one transaction, and every other write waits for it.
    limit: RECORDS_PER_WRITE,
  });
};

/**
 * What collects this node's usage and samples: for a satellite on their way
 * to the primary, else into the node's own database, where each record would
 * be a commit of its own. With many jobs those commits would keep whoever
 * saves something waiting.
 *
 * @param {RecordContext} ctx - The node
 * @returns {RecordBatch | null} Null on a satellite without a primary
 */
export const getRecords = ctx => {
  if (ctx.config.cluster.mode === 'satellite') {
    return getRemoteQueue(ctx)?.records ?? null;
  }

  const batch = localBatches.get(ctx.services) ?? localBatch(ctx);
  localBatches.set(ctx.services, batch);

  return batch;
};

/**
 * Where usage rows go: the primary for satellites (so the dashboard's totals
 * cover the whole cluster), else the store.
 *
 * @param {RecordContext} ctx - The node
 * @returns {UsageRecorder} The usage recorder
 */
export const getUsage = ctx => getRecords(ctx)?.usage ?? ctx.services.usage;

/**
 * Where resource samples go: the primary for satellites, else the store.
 *
 * @param {RecordContext} ctx - The node
 * @returns {RecordBatch['samples'] | SamplesService} The samples recorder
 */
export const getSamples = ctx =>
  getRecords(ctx)?.samples ?? ctx.services.samples;
