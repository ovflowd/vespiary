import { LOCAL_PROVIDER_IDS, PROVIDER_IDS } from '#config/constants.mjs';
import { hasErrorCode } from '#core/errors.mjs';
import { runtimeSupported } from '#providers/local/detect.mjs';
import { LOCAL_RUNTIMES } from '#providers/local/runtimes.mjs';
import { runsAgents, runsProviderJobs } from '#services/nodes.mjs';

import { launch } from './launch.mjs';
import { tryReady } from './readiness.mjs';
import { hold, track } from './runtime.mjs';

/** @import { ExecJob, ExecutorRuntime, TrackedJob } from './types.d.ts' */

/**
 * Whether this node's row says it runs agents. A node not registered yet
 * (the executor can start first) is taken to, as every node did before
 * capabilities existed.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @returns {Promise<boolean>} False when an admin switched `agents` off
 */
const agentsEnabled = async runtime => {
  try {
    const node = await runtime.ctx.services.nodes.get(runtime.ctx.nodeId);

    return runsAgents(node);
  } catch (error) {
    if (hasErrorCode(error, 'E_NOT_FOUND')) {
      return true;
    }

    throw error;
  }
};

/**
 * How many jobs this node runs at once.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @returns {Promise<number>} 0 without the `agents` capability, else
 * `cluster.capacity` from config.yaml, else `swarm.maxConcurrentJobs`, less
 * the runner slots (Claude sessions, GitHub runners) running on this node
 */
export const capacity = async runtime => {
  const agents = await agentsEnabled(runtime);

  if (!agents) {
    return 0;
  }

  const swarm = await runtime.ctx.services.settings.get('swarm');
  const total = runtime.ctx.config.cluster.capacity ?? swarm.maxConcurrentJobs;
  const runners = await runtime.ctx.services.runners.slotsInUse(
    runtime.ctx.nodeId
  );

  return Math.max(total - runners, 0);
};

/**
 * How many jobs of each provider this node may run at once, for the providers
 * it limits. A local model on one GPU serves one job well, and two would
 * share its memory. A provider the node cannot run (disabled, MLX off Apple
 * silicon, or anything but a local model on macOS) gets 0, so the queue
 * leaves its jobs to a node that can instead of handing them here to fail.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {{ platform: string, arch: string }} [host] - This node's platform
 * @returns {Promise<Record<string, number>>} Provider id → limit, for every
 * local provider and every provider the platform does not run
 */
export const providerLimits = async (
  runtime,
  host = { platform: process.platform, arch: process.arch }
) => {
  const providers = await runtime.ctx.services.settings.get('providers');
  /** @type {Record<string, number>} */
  const limits = Object.fromEntries(
    PROVIDER_IDS.filter(id => !runsProviderJobs(host.platform, id)).map(id => [
      id,
      0,
    ])
  );
  for (const id of LOCAL_PROVIDER_IDS) {
    const runnable =
      runsProviderJobs(host.platform, id) &&
      providers[id].enabled &&
      runtimeSupported(LOCAL_RUNTIMES[id], host);
    limits[id] = runnable ? providers[id].maxConcurrentJobs : 0;
  }

  return limits;
};

/**
 * Starts a leased job, or defers it while its previous attempt on this node is
 * still stopping.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {ExecJob} job - The leased job
 */
const startLeased = (runtime, job) => {
  if (!runtime.tracked.has(job.id)) {
    void track(runtime, launch(runtime, job));

    return;
  }

  runtime.log.info(
    { jobId: job.id },
    'job leased again while its previous attempt is stopping: starting it after'
  );
  runtime.deferred.set(job.id, job);
};

/**
 * Leases jobs until this node is full or the queue has nothing it may run. One
 * pass at a time.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @returns {Promise<void>}
 */
export const fill = async runtime => {
  const { flags, tracked, deferred } = runtime;
  if (flags.filling || !flags.running || !flags.ready) {
    return;
  }

  flags.filling = true;

  try {
    const limit = await capacity(runtime);
    const limits = await providerLimits(runtime);
    while (flags.running && tracked.size + deferred.size < limit) {
      const job = await runtime.queue.lease({
        nodeId: runtime.ctx.nodeId,
        capacity: limit,
        gpuCapacity: runtime.ctx.config.cluster.gpuCapacity,
        labels: runtime.ctx.config.cluster.labels,
        providerLimits: limits,
      });
      if (!job) {
        break;
      }

      startLeased(runtime, job);
    }
  } catch (error) {
    runtime.log.warn({ err: error }, 'leasing failed');
  } finally {
    flags.filling = false;
  }
};

/**
 * The job is done on this node: its slot frees up, and a newer lease of the
 * same job that waited for it starts.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 */
export const release = (runtime, item) => {
  const { tracked, deferred, flags } = runtime;
  clearTimeout(item.killTimer ?? undefined);

  if (tracked.get(item.id) === item) {
    tracked.delete(item.id);
  }

  if (!flags.running) {
    return;
  }

  const next = deferred.get(item.id);
  if (next && !tracked.has(item.id)) {
    deferred.delete(item.id);
    void track(runtime, launch(runtime, next));
  }

  void hold(runtime, fill(runtime));
};

/**
 * One scheduling pass: lease work when ready, else try to get ready.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @returns {Promise<void>}
 */
export const tick = async runtime => {
  if (runtime.flags.ready) {
    await fill(runtime);
  } else {
    await tryReady(runtime);
  }
};
