import os from 'node:os';

import { mem } from 'systeminformation';

import { DEFAULT_JOB_MEMORY } from '#services/queue/memory.mjs';

import { hostMemory, waitingForMemory } from './limits.mjs';
import {
  anonymousMemory,
  jobGroup,
  memoryCounter,
  memoryPressure,
} from './pool-cgroup.mjs';
import {
  growing,
  poolSlots,
  jobCeiling,
  poolHeadroom,
  rampingUp,
  resolveMemory,
} from './pool-model.mjs';
import { relievePressure } from './pool-pressure.mjs';
import { readCgroupStats, verifiedProcess } from './proc.mjs';

/** @import { Services } from '#services/types.d.ts' */
/** @import { HostMemory } from './limits.mjs' */
/** @import { ExecutorRuntime, TrackedJob } from './types.d.ts' */

/**
 * A reused wrapper PID must not credit another job's cgroup usage.
 * @param {TrackedJob} item - Local attempt
 */
const attemptGroup = async ({ pid, state }) => {
  if (!pid || state.launcher === 'detached') {
    return null;
  }
  const verified = await verifiedProcess(pid.pid, pid.startTime);
  return verified ? jobGroup(pid.pid) : null;
};

/**
 * Sample a lease, leaving its ceiling reserved when the sampler fails.
 * @param {TrackedJob} item - Local attempt
 * @param {number} ceiling - Default ceiling
 * @param {number} now - Sampling time
 */
const observeJob = async (item, ceiling, now) => {
  const { job } = item.state;
  const dir = await attemptGroup(item);
  const [current, peak, cap, anonymous, stats] = await Promise.all(
    dir
      ? [
          memoryCounter(dir, 'memory.current'),
          memoryCounter(dir, 'memory.peak'),
          memoryCounter(dir, 'memory.max'),
          anonymousMemory(dir),
          readCgroupStats(dir, '/'),
        ]
      : [null, null, null, null, null]
  );
  item.memoryPeak = Math.max(item.memoryPeak ?? 0, current ?? 0, peak ?? 0);
  const max =
    cap ?? Math.max(item.limits?.memoryMax ?? 0, job.memoryCeiling ?? ceiling);
  const estimate = job.memoryEstimate ?? Math.min(DEFAULT_JOB_MEMORY, max);
  return {
    id: job.id,
    projectId: job.projectId,
    title: job.title,
    provider: job.provider,
    model: item.state.model,
    effort: item.state.effort,
    accountId: job.accountId,
    leaseNode: job.leaseNode,
    startedAt: item.state.launchedAt,
    current,
    anonymous: cap === null ? null : anonymous,
    peak: item.memoryPeak,
    estimate,
    ramping: !item.pid || (current !== null && rampingUp(item, now)),
    ceiling: max,
    progress: stats?.cpuUsec ?? null,
    priority: job.priority,
    growing: growing(item.state.launchedAt, now, item.memoryPeak, estimate),
    paused: item.state.memoryPausedAt !== undefined,
  };
};

/** @typedef {Omit<Awaited<ReturnType<typeof observeJob>>, 'anonymous' | 'growing'>} PoolJob */

/**
 * Read the host independently of the job pool, including pressure and CPU load.
 * @returns {Promise<{memory: HostMemory & {creditAnonymous?: boolean}, psi: number|null, cpus: number, load: number}>} Capacity counters
 */
export const sampleCapacityHost = async () => {
  const [physical, psi] = await Promise.all([mem(), memoryPressure()]);
  const memory = await hostMemory(physical);
  // The host load average includes work outside the daemon's CPU affinity.
  const cpus = os.cpus().length;
  return {
    memory: {
      ...memory,
      creditAnonymous: memory.available === physical.available,
    },
    psi,
    cpus: cpus || 1,
    load: cpus ? os.loadavg()[0] : 0,
  };
};

/**
 * Account for local leases that are waiting for an earlier lease to stop.
 * @param {ExecutorRuntime} runtime - Local leases
 * @param {number} ceiling - Default ceiling
 * @param {number} now - Sampling time
 */
const observeJobs = async (runtime, ceiling, now) => {
  const deferred = [...runtime.deferred.values()];
  const jobs = await Promise.all(
    runtime.tracked.values().map(item => observeJob(item, ceiling, now))
  );
  for (const job of deferred) {
    jobs.push({
      id: job.id,
      projectId: job.projectId,
      title: job.title,
      provider: job.provider,
      model: job.model ?? null,
      effort: job.effort,
      accountId: job.accountId,
      leaseNode: job.leaseNode,
      startedAt: job.startedAt,
      current: null,
      anonymous: null,
      peak: 0,
      estimate: job.memoryEstimate ?? ceiling,
      ceiling: job.memoryCeiling ?? ceiling,
      progress: null,
      priority: job.priority,
      growing: false,
      ramping: true,
      paused: false,
    });
  }
  return jobs;
};

/**
 * Explain the first constraint that currently holds admission.
 * @param {{pressure:boolean,slots:{cpu:number,limit:number},ramping:boolean}} snapshot - Current guards
 */
const admissionConstraint = ({ pressure, slots, ramping }) => {
  if (pressure) {
    return 'Memory pressure';
  }
  if (slots.cpu === 0) {
    return 'CPU load';
  }
  if (slots.limit === 0) {
    return 'Concurrent job limit';
  }
  return ramping ? 'Job starting' : null;
};

/**
 * Read the slice counters together so a missing slice has no measured usage.
 * @param {string|null} group - The configured slice, when reachable
 * @returns {Promise<[number|null, number|null, number|null]>} Ceiling, usage and pressure
 */
export const sampleSlice = async group =>
  group
    ? Promise.all([
        memoryCounter(group, 'memory.max'),
        memoryCounter(group, 'memory.current'),
        memoryPressure(`${group}/memory.pressure`),
      ])
    : [null, null, null];

/**
 * Point operators to the manager responsible for the pool.
 * @param {boolean} isolated - Separate agent user
 * @param {string} launcher - Effective launcher when not isolated
 */
export const sliceHint = (isolated, launcher) => {
  if (isolated) {
    return 'Check vespiary-agents.slice and vespiary-memory.socket with systemctl. Reinstall the system units if missing.';
  }
  if (launcher === 'detached') {
    return 'Detached jobs have no systemd memory slice.';
  }
  return 'Check systemctl --user status vespiary-agents.slice and cgroup v2 memory delegation.';
};

/**
 * Keep host accounting details out of the public job snapshot.
 * @param {Awaited<ReturnType<typeof observeJob>>} observation - Local sample
 */
const publicJob = ({ anonymous: _anonymous, growing: _growing, ...job }) => job;

/**
 * A consistent snapshot for the scheduler and every presentation surface.
 * @param {ExecutorRuntime} runtime - Local executor
 * @param {number} limit - Effective concurrency limit
 */
const poolSnapshot = async (runtime, limit) => {
  const { settings } = runtime.ctx.services;
  const [{ memory }, executor, hostSample] = await Promise.all([
    settings.get('swarm'),
    settings.get('executor'),
    runtime.sampleCapacityHost(),
  ]);
  const { memory: host, psi, cpus, load } = hostSample;
  const requested = resolveMemory(memory.maxTotal, host.total);
  const reserve = resolveMemory(memory.reserveForHost, host.total);
  const group = await runtime.getSlice(runtime, requested, executor.launcher);
  const systemd = executor.launcher !== 'detached' && runtime.flags.systemd;
  const [enforcedMax, sliceUsage, poolPsi] = await runtime.sampleSlice(group);
  const max = Math.min(requested, enforcedMax ?? Infinity);
  const ceiling = jobCeiling(executor.limits.memoryMax, max);
  const now = runtime.ctx.clock.now();
  const observations = await observeJobs(runtime, ceiling, now);
  const headroom = poolHeadroom(
    host,
    { max, reserve, sliceUsage },
    observations
  );
  const jobs = observations.map(publicJob);
  const pressure =
    (psi ?? 0) >= memory.pressureAvg10 ||
    (poolPsi ?? 0) >= memory.pressureAvg10 ||
    host.available < reserve ||
    headroom.used >= max;
  const cpu = Math.max(0, Math.ceil(cpus * memory.loadPerCpu - load));
  const ramping = jobs.some(job => job.ramping);
  const slots = poolSlots(
    pressure ? 0 : headroom.poolFree,
    Math.min(ceiling, DEFAULT_JOB_MEMORY),
    { cpu, limit, running: jobs.length }
  );
  return {
    max,
    requested,
    enforcedMax,
    enforcementHint:
      enforcedMax === null
        ? sliceHint(runtime.isolated, systemd ? 'systemd' : 'detached')
        : null,
    reserve,
    ...headroom,
    hostFree: host.available,
    hostTotal: host.total,
    psi,
    poolPsi,
    jobs,
    slots,
    ramping,
    pressure,
    ceiling,
    auto: memory.auto,
    at: now,
    nextEstimate: /** @type {number|null} */ (null),
    reason: admissionConstraint({ pressure, slots, ramping }),
  };
};

/** @typedef {Awaited<ReturnType<typeof poolSnapshot>>} PoolSnapshot */

/** @type {WeakMap<Services, PoolSnapshot>} */
export const liveCapacity = new WeakMap();

/**
 * Refresh the admission snapshot even when the configured job count is full.
 * @param {ExecutorRuntime} runtime - Local executor
 * @param {number} limit - Effective concurrency limit
 */
export const updatePool = async (runtime, limit) => {
  const snapshot = await poolSnapshot(runtime, limit);
  await relievePressure(runtime, snapshot);
  liveCapacity.set(runtime.ctx.services, snapshot);
  setPoolReason(runtime, snapshot.reason);
  return snapshot;
};

/**
 * Share the scheduler's decision with existing consumers of the wait flag.
 * @param {ExecutorRuntime} runtime - Local executor
 * @param {string|null} reason - Deciding constraint
 */
export const setPoolReason = (runtime, reason) => {
  const { services } = runtime.ctx;
  const snapshot = liveCapacity.get(services);
  if (snapshot) {
    snapshot.reason = reason;
  }
  if (reason === 'Memory pressure' || reason === 'Insufficient memory') {
    waitingForMemory.add(services);
  } else {
    waitingForMemory.delete(services);
  }
};
