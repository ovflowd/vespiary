import { mem } from 'systeminformation';

import { LOCAL_PROVIDER_IDS, PROVIDER_IDS } from '#config/constants.mjs';
import { runtimeSupported } from '#providers/local/detect.mjs';
import { LOCAL_RUNTIMES } from '#providers/local/runtimes.mjs';
import { verifiedLogin } from '#providers/login.mjs';
import { runsProviderJobs } from '#services/nodes.mjs';
import { accountReasons } from '#services/queue/fallbacks.mjs';

import { ownJobCapacity } from './capacity.mjs';
import { installed, isolatedBudget } from './controls.mjs';
import { launch } from './launch.mjs';
import {
  hostMemory,
  memoryBytes,
  memorySlots,
  waitingForMemory,
} from './limits.mjs';
import {
  cgroupUsage,
  listProcesses,
  processTree,
  systemConstants,
} from './proc.mjs';
import { tryReady } from './readiness.mjs';
import { hold, track } from './runtime.mjs';
import { probeWaiting } from './verification.mjs';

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
 * Reserve the unused part of each running unit's budget. A new lease
 * consumes its whole budget even before the wrapper has a pid.
 *
 * @param {ExecutorRuntime} runtime - The local leases
 * @param {number} budget - Bytes per job
 * @returns {Promise<number>} Extra leases this host can accept
 */
const availableSlots = async (runtime, budget) => {
  let processes;
  let reserved = runtime.deferred.size * budget;
  for (const { pid, state, limits } of runtime.tracked.values()) {
    let stats = null;
    if (pid && state.launcher !== 'detached') {
      stats = await cgroupUsage(pid.pid);
    } else if (pid && process.platform === 'linux') {
      if (!processes) {
        processes = await listProcesses();
      }
      const { pageSize } = await systemConstants();
      stats = {
        memoryBytes: processTree(processes, [pid.pid]).reduce(
          (sum, p) => sum + p.rssPages * pageSize,
          0
        ),
        memoryMax: null,
      };
    }
    reserved += Math.max(
      0,
      Math.max(stats?.memoryMax ?? limits?.memoryMax ?? 0, budget) -
        (stats?.memoryBytes ?? 0)
    );
  }
  const host = await mem();
  const memory = await hostMemory(host);
  const idle = !runtime.tracked.size && !runtime.deferred.size;
  return memorySlots(memory, budget, reserved, idle);
};

/**
 * Local leases verify stored keys against the actual job pin. Only CLI homes
 * need per-account login checks before the transaction. A satellite reports
 * its default selection without sending account ids to the primary.
 * @param {ExecutorRuntime['ctx']['services']['accounts']} accounts - Node accounts
 * @param {string} id - Provider
 * @param {boolean} own - Has configured accounts
 * @param {boolean} local - Leases against this store
 */
const loginChecks = async (accounts, id, own, local) => {
  if (!own) {
    return [undefined];
  }
  const free = await accounts.candidates(id);
  const checks = local ? free.filter(a => !a.secret.set) : free.slice(0, 1);
  return checks.length ? checks : [undefined];
};

/**
 * Check only the credential matching this login.
 * @param {ExecutorRuntime} runtime - The executor
 * @param {string} id - Provider
 * @param {import('#services/types.d.ts').Account|undefined} selected - Selected account
 * @param {import('#providers/types.d.ts').ProviderStatus} status - Detected login
 */
const loginReason = async ({ ctx }, id, selected, { detected, login }) => {
  if (login.authenticated === false) {
    return 'is signed out';
  }
  const swarm = await ctx.services.settings.get('swarm');
  const verified = await ctx.services.accounts.verified(id, selected, {
    hours: swarm.verificationHours,
    allowLogin: login.authenticated === true || Boolean(detected.local),
  });
  return verifiedLogin(login, selected, verified) ? null : 'is unverified';
};

/**
 * A satellite cannot see the primary's policy. Send exclusions for all
 * providers, without credentials or raw detector diagnostics.
 * @param {ExecutorRuntime} runtime - The executor
 */
export const nodeAvailability = async runtime => {
  const { services } = runtime.ctx;
  const providers = await services.settings.get('providers');
  const accounts = await services.accounts.list({ enabled: true });
  const local = runtime.ctx.config.cluster.mode !== 'satellite';
  const reasons = new Map();
  await accountReasons(services.accounts, reasons);
  await Promise.all(
    PROVIDER_IDS.map(async id => {
      if (!providers[id].enabled || !runsProviderJobs(process.platform, id)) {
        reasons.set(id, 'is disabled');
        return;
      }
      const own = accounts.some(a => a.provider === id);
      const checks = await loginChecks(services.accounts, id, own, local);
      for (const selected of checks) {
        const { detected, login } = await runtime.detector.status(
          id,
          providers,
          {
            accounts: selected ? [selected] : [],
            selectedOnly: true,
            home: runtime.paths.home,
          }
        );
        if (detected.installed === false || detected.local?.running === false) {
          reasons.set(id, 'is unavailable');
          return;
        }
        if (reasons.has(id) || (local && own && !selected)) {
          return;
        }
        const reason = await loginReason(runtime, id, selected, {
          detected,
          login,
        });
        if (reason) {
          reasons.set(local && selected ? selected.id : id, reason);
        }
      }
    })
  );
  return Object.fromEntries(reasons);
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
    const { services } = runtime.ctx;
    if (tracked.size + deferred.size >= limit) {
      waitingForMemory.delete(services);
      return;
    }
    const executor = await services.settings.get('executor');
    let budget = memoryBytes(executor.limits.memoryMax);
    if (runtime.isolated) {
      const actual = await installed();
      budget = isolatedBudget(executor.limits, actual);
    }
    let slots = await availableSlots(runtime, budget);
    const limits = await providerLimits(runtime);
    waitingForMemory.delete(services);
    const unavailable = await nodeAvailability(runtime);
    while (flags.running && tracked.size + deferred.size < limit) {
      if (slots <= 0) {
        waitingForMemory.add(services);
        break;
      }
      /** @type {Map<string,{id:string,pin:string|null}>} */
      const due = new Map();
      const job = await runtime.queue.lease({
        /**
         * @param {string} id - Provider
         * @param {string|null} pin - Requested credential
         */
        verificationDue: (id, pin) =>
          due.set(JSON.stringify([id, pin]), { id, pin }),
        nodeId: runtime.ctx.nodeId,
        capacity: limit,
        gpuCapacity: runtime.ctx.config.cluster.gpuCapacity,
        labels: runtime.ctx.config.cluster.labels,
        unavailable,
        verifiedProviders: PROVIDER_IDS.filter(
          id => !Object.hasOwn(unavailable, id)
        ),
        providerLimits: limits,
      });
      if (due.size) {
        void hold(runtime, probeWaiting(runtime, due));
      }
      if (!job) {
        break;
      }

      slots -= 1;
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
  item.resourceWatch?.abort();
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
