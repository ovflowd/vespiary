import os from 'node:os';

import { mem } from 'systeminformation';

import { DEFAULT_JOB_MEMORY } from '#services/queue/memory.mjs';

import { lacksRoom } from '../disk-room.mjs';
import { fileCache } from '../job-memory.mjs';
import { cpuOffer, hostMemory, waitingForMemory } from '../limits.mjs';
import { assessMemory, explainsPsi, growthRoom } from '../memory-policy.mjs';
import { limitsInForce } from '../node-limits.mjs';
import { memoryCounter, memoryPressure } from './cgroup.mjs';
import {
  poolSlots,
  jobCeiling,
  poolHeadroom,
  resolveMemory,
} from './model.mjs';
import { observeJobs, publicJob } from './observe.mjs';
import { relievePressure } from './pressure.mjs';
import { POOL_REASON } from './reasons.mjs';

/** @import { Services } from '#services/types.d.ts' */
/** @import { HostMemory } from '../limits.mjs' */
/** @import { SampleContext } from './observe.mjs' */
/** @import { PoolReason } from './reasons.mjs' */
/** @import { ExecutorRuntime } from '../types.d.ts' */

/**
 * Read the host independently of the job pool, including pressure and CPU load.
 * @returns {Promise<{memory: HostMemory & {creditAnonymous?: boolean}, psi: number|null,available?:number, cpus: number, load: number}>} Capacity counters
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
    available: os.availableParallelism(),
    load: cpus ? os.loadavg()[0] : 0,
  };
};

/** Why a node that runs as many jobs as it may takes no more. */
export const JOB_LIMIT = POOL_REASON.jobLimit;

/**
 * Explain the first constraint that currently holds admission.
 * @param {{full:boolean,memory:ReturnType<typeof assessMemory>,slots:{cpu:number,limit:number},ramping:boolean}} snapshot - Current guards
 * @returns {PoolReason|null} The constraint
 */
const admissionConstraint = ({ full, memory, slots, ramping }) => {
  if (full) {
    return POOL_REASON.disk;
  }
  if (memory === 'pressure') {
    return POOL_REASON.memoryPressure;
  }
  if (memory === 'limit') {
    return POOL_REASON.memoryLimit;
  }
  if (slots.cpu === 0) {
    return POOL_REASON.cpu;
  }
  if (slots.limit === 0) {
    return JOB_LIMIT;
  }
  return ramping ? POOL_REASON.starting : null;
};

/**
 * Read the slice counters together so a missing slice has no measured usage.
 * @param {string|null} group - The configured slice, when reachable
 * @returns {Promise<[number|null, number|null, number|null, number?]>} Ceiling, usage, pressure and file cache
 */
export const sampleSlice = async group =>
  group
    ? Promise.all([
        memoryCounter(group, 'memory.max'),
        memoryCounter(group, 'memory.current'),
        memoryPressure(`${group}/memory.pressure`),
        fileCache(group),
      ])
    : [null, null, null];

/**
 * Point operators to the manager responsible for the pool.
 * @param {boolean} isolated - Separate agent user
 * @param {string} launcher - Effective launcher when not isolated
 * @returns {'Check vespiary-agents.slice and vespiary-memory.socket with systemctl. Reinstall the system units if missing.' | 'Detached jobs have no systemd memory slice.' | 'Check systemctl --user status vespiary-agents.slice and cgroup v2 memory delegation.'}
 * An operator-facing hint specific to the launcher.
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
 * Weigh the node's memory against its jobs. A job held by its own limit is
 * remembered until the PSI averages forget it too. File cache that finished jobs
 * left in the slice belongs to nobody, and the kernel drops it when the pool
 * fills up, so it neither fills the pool nor takes room from running jobs.
 * @param {ExecutorRuntime} runtime - Local executor
 * @param {Awaited<ReturnType<typeof sampleCapacityHost>>} hostSample - Host counters
 * @param {{max:number,reserve:number,sliceUsage:number|null,sliceCache?:number,psi:number|null} & SampleContext} pool - Pool counters and the sample they belong to
 * @param {Awaited<ReturnType<typeof observeJobs>>} jobs - Local leases
 * @returns {{ state: 'pressure' | 'limit' | 'ok'; headroom: { left: number; growthRoom: number; used: number; reserved: number; poolFree: number; free: number; }; }}
 * Updated job estimates and headroom for admission.
 */
export const weighMemory = (runtime, { memory: host, psi }, pool, jobs) => {
  const { max, reserve, now, threshold } = pool;
  if (jobs.some(job => job.held)) {
    runtime.memoryHeldAt = now;
  }
  const cache = jobs.reduce((sum, job) => sum + job.cache, 0);
  const leftover = Math.max(0, (pool.sliceCache ?? 0) - cache);
  // Discount only the slice reading so measured job usage remains a floor.
  const sliceUsage = Math.max(0, (pool.sliceUsage ?? 0) - leftover);
  const headroom = poolHeadroom(host, { max, reserve, sliceUsage }, jobs);
  const { used } = headroom;
  const state = assessMemory({
    psi,
    poolPsi: pool.psi,
    threshold,
    host,
    reserve,
    used,
    max,
    selfInflicted: explainsPsi(runtime.memoryHeldAt, now),
  });
  return {
    state,
    headroom: {
      ...headroom,
      left: Math.max(0, Math.min(host.available, max - used)),
      growthRoom: growthRoom(
        host,
        { max, reserve, used, reserved: headroom.reserved },
        cache
      ),
    },
  };
};

/**
 * A consistent snapshot for the scheduler and every presentation surface.
 * @param {ExecutorRuntime} runtime - Local executor
 * @param {number} limit - Effective concurrency limit
 * @returns {Promise<{ offered:ReturnType<typeof cpuOffer>,hostFree: number; hostTotal: number; psi: number | null; poolPsi: number | null; jobs: { id: string; projectId: string; title: string; provider: string; model: string | null; effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | null | undefined; accountId: string | null; leaseNode: string | null; startedAt: number | null; peak: number; ramping: boolean; progress: number | null; priority: number; paused: boolean; growth: number; held: boolean; stalled: boolean; softLimit: number | null; unreclaimable: number | null; current: number | null; estimate: number; ceiling: number; }[]; slots: { memory: number; cpu: number; limit: number; }; ramping: boolean; pressure: boolean; ceiling: number; auto: boolean; at: number; nextEstimate: number | null; reason: PoolReason | null; left: number; growthRoom: number; used: number; reserved: number; poolFree: number; free: number; max: number; requested: number; enforcedMax: number | null; enforcementHint: string | null; reserve: number; }>}
 * Current usage, headroom, and any enforcement diagnostic.
 */
const poolSnapshot = async (runtime, limit) => {
  const [{ memory, limits, launcher: kind }, hostSample] = await Promise.all([
    limitsInForce(runtime.ctx),
    runtime.sampleCapacityHost(),
  ]);
  const { memory: host, psi, cpus, available, load } = hostSample;
  const requested = resolveMemory(memory.maxTotal, host.total);
  const reserve = resolveMemory(memory.reserveForHost, host.total);
  const group = await runtime.getSlice(runtime, requested, kind);
  const systemd = kind !== 'detached' && runtime.flags.systemd;
  const [enforcedMax, sliceUsage, poolPsi, sliceCache] =
    await runtime.sampleSlice(group);
  const max = Math.min(requested, enforcedMax ?? Infinity);
  const ceiling = jobCeiling(limits.memoryMax, max);
  const now = runtime.ctx.clock.now();
  const context = { ceiling, now, threshold: memory.pressureAvg10 };
  const observations = await observeJobs(runtime, context);
  const { state, headroom } = weighMemory(
    runtime,
    hostSample,
    { max, reserve, sliceUsage, sliceCache, psi: poolPsi, ...context },
    observations
  );
  const jobs = observations.map(publicJob);
  const full = await lacksRoom(runtime);
  const pressure = state === 'pressure';
  const cpu = Math.max(0, Math.ceil(cpus * memory.loadPerCpu - load));
  const ramping = jobs.some(job => job.ramping);
  const slots = poolSlots(
    pressure ? 0 : headroom.poolFree,
    Math.min(ceiling, DEFAULT_JOB_MEMORY),
    { cpu, limit, running: jobs.length }
  );
  const launcher = systemd ? 'systemd' : 'detached';

  return {
    max,
    requested,
    enforcedMax,
    enforcementHint:
      enforcedMax === null ? sliceHint(runtime.isolated, launcher) : null,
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
    offered: cpuOffer(limits, available ?? cpus, leasedJobs(runtime)),
    auto: memory.auto,
    at: now,
    nextEstimate: /** @type {number|null} */ (null),
    reason: admissionConstraint({ full, memory: state, slots, ramping }),
  };
};

/** @typedef {Awaited<ReturnType<typeof poolSnapshot>>} PoolSnapshot */

/** @type {WeakMap<Services, PoolSnapshot>} */
export const liveCapacity = new WeakMap();

/**
 * Refresh the admission snapshot even when the configured job count is full.
 * @param {ExecutorRuntime} runtime - Local executor
 * @param {number} limit - Effective concurrency limit
 * @returns {Promise<{ offered:ReturnType<typeof cpuOffer>,hostFree: number; hostTotal: number; psi: number | null; poolPsi: number | null; jobs: { id: string; projectId: string; title: string; provider: string; model: string | null; effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | null | undefined; accountId: string | null; leaseNode: string | null; startedAt: number | null; peak: number; ramping: boolean; progress: number | null; priority: number; paused: boolean; growth: number; held: boolean; stalled: boolean; softLimit: number | null; unreclaimable: number | null; current: number | null; estimate: number; ceiling: number; }[]; slots: { memory: number; cpu: number; limit: number; }; ramping: boolean; pressure: boolean; ceiling: number; auto: boolean; at: number; nextEstimate: number | null; reason: PoolReason | null; left: number; growthRoom: number; used: number; reserved: number; poolFree: number; free: number; max: number; requested: number; enforcedMax: number | null; enforcementHint: string | null; reserve: number; }>}
 * The latest snapshot, even if the scheduler cannot offer a lease.
 */
export const updatePool = async (runtime, limit) => {
  const snapshot = await poolSnapshot(runtime, limit);
  await relievePressure(runtime, snapshot);
  // A raised limit takes its room before the next lease is offered any.
  snapshot.slots.memory = poolSlots(
    snapshot.pressure ? 0 : snapshot.poolFree,
    Math.min(snapshot.ceiling, DEFAULT_JOB_MEMORY),
    { ...snapshot.slots, running: snapshot.jobs.length }
  ).memory;
  liveCapacity.set(runtime.ctx.services, snapshot);
  setPoolReason(runtime, snapshot.reason);
  return snapshot;
};

/** @type {Set<PoolReason>} */
const MEMORY_REASONS = new Set([
  POOL_REASON.memoryPressure,
  POOL_REASON.memoryLimit,
  POOL_REASON.paused,
  POOL_REASON.insufficient,
]);

/**
 * Share the scheduler's decision with existing consumers of the wait flag.
 * @param {ExecutorRuntime} runtime - Local executor
 * @param {PoolReason|null} reason - Deciding constraint
 */
export const setPoolReason = (runtime, reason) => {
  const { services } = runtime.ctx;
  const snapshot = liveCapacity.get(services);
  if (snapshot) {
    snapshot.reason = reason;
  }
  if (reason && MEMORY_REASONS.has(reason)) {
    waitingForMemory.add(services);
  } else {
    waitingForMemory.delete(services);
  }
};

/** @param {ExecutorRuntime} runtime - Local leases
 * @returns {Array<{reservedCores?:number|null,metadata?:Record<string,unknown>}>} Jobs consuming a CPU reservation */
function leasedJobs(runtime) {
  return [
    ...runtime.tracked
      .values()
      .filter(
        item =>
          item.state.phase !== 'preparing' ||
          !item.stopping ||
          item.pid !== null
      )
      .map(item => item.state.job),
    ...runtime.deferred.values(),
  ];
}
