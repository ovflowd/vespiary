import { nodeRules } from '#cluster/follow-rules.mjs';
import { LOCAL_PROVIDER_IDS, PROVIDER_IDS } from '#config/constants.mjs';
import { requestedCores } from '#config/sections/capacity.mjs';
import { isTokenRefusal } from '#core/errors.mjs';
import { runtimeSupported } from '#providers/local/detect.mjs';
import { LOCAL_RUNTIMES } from '#providers/local/runtimes.mjs';
import { runsProviderJobs } from '#services/nodes.mjs';
import { accountReasons } from '#services/queue/availability.mjs';

import { ownJobCapacity } from './capacity.mjs';
import { heldClones } from './clone-holds.mjs';
import { launch } from './launch.mjs';
import { JOB_LIMIT, setPoolReason, updatePool } from './pool/index.mjs';
import { poolSlots } from './pool/model.mjs';
import { POOL_REASON } from './pool/reasons.mjs';
import { notReadyReason, tryReady } from './readiness.mjs';
import { hold, track } from './runtime.mjs';

/** @import { LeaseRequest } from '#cluster/types.d.ts' */
/** @import { PoolReason } from './pool/reasons.mjs' */
/** @import { ExecJob, ExecutorRuntime, TrackedJob } from './types.d.ts' */

/**
 * How many jobs this node runs at once.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @returns {Promise<number>} 0 without the `agents` capability, else
 * `cluster.capacity` from config.yaml, else `swarm.maxConcurrentJobs`, less
 * the runner slots (Claude sessions, GitHub runners) running on this node
 */
export const capacity = async runtime => {
  const own = await ownJobCapacity(runtime.ctx);

  return own.limit ?? 0;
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

/** A new job can be queued before the cancelled wrapper has finished saving.
 * @param {ExecJob} job - Leased attempt
 * @returns {string} Job whose cleanup must finish first */
function snapshotSource(job) {
  const prior = job.metadata.unfinished;
  return prior && !prior.fresh && prior.node === job.leaseNode
    ? prior.id
    : job.id;
}

/**
 * Starts a leased job, or defers it while its previous attempt on this node is
 * still stopping.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {ExecJob} job - The leased job
 */
const startLeased = (runtime, job) => {
  if (
    !runtime.tracked.has(job.id) &&
    !runtime.tracked.has(snapshotSource(job))
  ) {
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
 * A satellite cannot see the primary's policy. Send exclusions for all
 * providers, without credentials or raw detector diagnostics.
 * @param {ExecutorRuntime} runtime - The executor
 * @returns {Promise<Record<string, string>>}
 * Exclusion reasons keyed by provider ID.
 */
export const nodeAvailability = async runtime => {
  const { services } = runtime.ctx;
  const providers = await services.settings.get('providers');
  const accounts = await services.accounts.list({ enabled: true });
  const reasons = new Map();
  await accountReasons(services.accounts, reasons);
  await Promise.all(
    PROVIDER_IDS.map(async id => {
      if (!providers[id].enabled || !runsProviderJobs(process.platform, id)) {
        reasons.set(id, 'is disabled');
        return;
      }
      const { detected, login } = await runtime.detector.status(id, providers, {
        accounts,
        home: runtime.paths.home,
      });
      if (detected.installed === false || detected.local?.running === false) {
        reasons.set(id, 'is unavailable');
      } else if (login.authenticated === false) {
        reasons.set(id, 'is signed out');
      }
    })
  );
  return Object.fromEntries(reasons);
};

/**
 * What a satellite brings to a lease beyond what every node does.
 *
 * @param {ExecutorRuntime} runtime - The executor
 * @returns {Promise<Pick<LeaseRequest, 'accounts' | 'rules'>>} Its accounts
 * and rules, nothing on other nodes
 */
const satelliteOffer = async ({ ctx, queue }) => {
  if (!('remote' in queue)) {
    return {};
  }

  const rules = await nodeRules(ctx);

  return { accounts: ctx.services.accounts, rules };
};

/**
 * Logs a failed lease. After a refused node token, as on a node that was
 * removed, asking again every pass would never end: getting ready backs off
 * instead, and doctor shows why.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {unknown} error - What the lease threw
 */
const leasingFailed = ({ log, flags }, error) => {
  log.warn({ err: error }, 'leasing failed');

  if (isTokenRefusal(error)) {
    flags.ready = false;
    flags.notReady = notReadyReason(error);
  }
};

/**
 * Notes what the next job waits for when the node gets none.
 *
 * @returns {{ wait: { memory: number, reason: PoolReason | null }, onWait: Pick<LeaseRequest, 'memoryBlocked' | 'cpuBlocked'> }}
 * The memory it needs and the reason, and what the queue calls to set them
 */
const waitNotes = () => {
  const wait = { memory: 0, reason: /** @type {PoolReason | null} */ (null) };
  return {
    wait,
    onWait: {
      /** @param {number} estimate - Reservation blocked by available memory */
      memoryBlocked: estimate => {
        wait.memory = estimate;
        wait.reason = POOL_REASON.insufficient;
      },
      /** The CPU cores it needs are reserved. */
      cpuBlocked: () => {
        wait.reason = POOL_REASON.insufficientCpu;
      },
    },
  };
};

/**
 * Leases one job per ramp-up window.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @returns {Promise<void>}
 */
export const fill = async runtime => {
  const { flags } = runtime;
  if (flags.filling || !flags.running || !flags.ready) {
    return;
  }

  flags.filling = true;

  try {
    const limit = await capacity(runtime);
    const pool = await updatePool(runtime, limit);
    // At its job limit the node with the store still asks: the queue gives
    // it nothing but a merge queue candidate that only it may sign.
    const signsOnly = pool.reason === JOB_LIMIT && !('remote' in runtime.queue);
    if (pool.reason && !signsOnly) {
      return;
    }
    const limits = await providerLimits(runtime);
    const unavailable = await nodeAvailability(runtime);
    const satellite = await satelliteOffer(runtime);
    const { wait, onWait } = waitNotes();
    if (!flags.running) {
      return;
    }
    const leaseSentAt = runtime.ctx.clock.now();
    const job = await runtime.queue.lease({
      nodeId: runtime.ctx.nodeId,
      capacity: limit,
      signedOnly: signsOnly,
      gpuCapacity: runtime.ctx.config.cluster.gpuCapacity,
      labels: runtime.ctx.config.cluster.labels,
      unavailable,
      ...satellite,
      noGitHooks: !runtime.isolated,
      heldProjects: heldClones(runtime.ctx.nodeId, leaseSentAt),
      providerLimits: limits,
      cpu: pool.offered,
      memory: { free: pool.free, ceiling: pool.ceiling, auto: pool.auto },
      ...onWait,
    });
    const estimate = job?.memoryEstimate ?? wait.memory;
    if (estimate) {
      pool.nextEstimate = estimate;
      pool.slots = poolSlots(pool.poolFree, estimate, {
        cpu: pool.slots.cpu,
        limit,
        running: pool.jobs.length,
      });
    }
    if (job) {
      const reservedCores = requestedCores(job.metadata.cpu, pool.offered);
      startLeased(runtime, { ...job, leaseSentAt, reservedCores });
    } else if (wait.reason) {
      setPoolReason(runtime, wait.reason);
    }
  } catch (error) {
    leasingFailed(runtime, error);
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
  item.resourceWatch?.abort();
  clearTimeout(item.killTimer ?? undefined);

  if (tracked.get(item.id) === item) {
    tracked.delete(item.id);
  }

  if (!flags.running) {
    return;
  }

  for (const next of deferred.values()) {
    if (!tracked.has(next.id) && !tracked.has(snapshotSource(next))) {
      deferred.delete(next.id);
      void track(runtime, launch(runtime, next));
    }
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
