import { readCgroupStats } from '#core/cgroup-stats.mjs';
import { verifiedProcess } from '#core/proc.mjs';
import { DEFAULT_JOB_MEMORY } from '#services/queue/memory.mjs';

import { readJobMemory } from '../job-memory.mjs';
import {
  grantedLimit,
  growthReserve,
  heldByLimit,
  stalledByLimit,
} from '../memory-policy.mjs';
import { anonymousMemory, jobGroup, memoryCounter } from './cgroup.mjs';
import { growing, rampingUp } from './model.mjs';

/** @import { ExecutorRuntime, TrackedJob } from '../types.d.ts' */

/** @typedef {{ceiling:number,now:number,threshold:number}} SampleContext */

/**
 * A reused wrapper PID must not credit another job's cgroup usage. The group of
 * an isolated job is known, also once only processes the wrapper left run in it.
 * @param {TrackedJob} item - Local attempt
 * @returns {Promise<string | null>}
 * Null when the wrapper can no longer be verified.
 */
const attemptGroup = async ({ pid, state }) => {
  if (state.wrapper) {
    return state.wrapper.group;
  }
  if (!pid || state.launcher === 'detached') {
    return null;
  }
  const verified = await verifiedProcess(pid.pid, pid.startTime);
  return verified ? jobGroup(pid.pid) : null;
};

/**
 * What the job may use, and whether its own soft limit holds it back.
 * @param {TrackedJob} item - Local attempt
 * @param {{current:number|null,estimate:number,ceiling:number}} usage - Usage and reservation
 * @param {Awaited<ReturnType<typeof readJobMemory>>|null} memory - Cgroup reading
 * @param {SampleContext} context - Shared by every job of this sample
 * @returns {{ cache: number; paused: boolean; growth: number; held: boolean; stalled: boolean; softLimit: number | null; unreclaimable: number | null; growing: boolean; granted: number; current: number | null; estimate: number; ceiling: number; }}
 * The observed counters and the attempt's remaining growth reservation.
 */
export const jobLimit = (item, usage, memory, { now, threshold }) => {
  const { softLimit, unreclaimable, cache, psi } = memory ?? {
    softLimit: null,
    unreclaimable: null,
    cache: 0,
    psi: null,
  };
  const { launchedAt, memoryRaisedAt, memoryPausedAt } = item.state;
  const reading = {
    ...usage,
    softLimit,
    unreclaimable,
    growing: growing(launchedAt, now, item.memoryPeak ?? 0, usage.estimate),
    granted: grantedLimit(softLimit, memoryRaisedAt, now),
  };
  const paused = memoryPausedAt !== undefined;
  const held = !paused && heldByLimit({ ...reading, psi }, threshold);
  return {
    ...reading,
    cache,
    paused,
    growth: growthReserve(reading),
    held,
    stalled: stalledByLimit(held, psi),
  };
};

/**
 * Whether a job still starts, which holds back the next one. One that was
 * stopped while its preparation goes on starts nothing any more.
 *
 * @param {TrackedJob} item - The lease
 * @param {number | null} current - The memory it uses, if that can be read
 * @param {number} now - Sampling time
 * @returns {boolean} True while the next job waits for it
 */
const starting = (item, current, now) =>
  item.pid ? current !== null && rampingUp(item, now) : !item.stopping;

/**
 * Sample a lease, leaving its ceiling reserved when the sampler fails.
 * @param {TrackedJob} item - Local attempt
 * @param {SampleContext} context - Shared by every job of this sample
 * @returns {Promise<{ id: string; projectId: string; title: string; provider: string; model: string | null; effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | null | undefined; accountId: string | null; leaseNode: string | null; startedAt: number | null; anonymous: number | null; peak: number; ramping: boolean; progress: number | null; priority: number; cache: number; paused: boolean; growth: number; held: boolean; stalled: boolean; softLimit: number | null; unreclaimable: number | null; growing: boolean; granted: number; current: number | null; estimate: number; ceiling: number; }>}
 * A scheduler entry with lease identity and any available measurements.
 */
const observeJob = async (item, context) => {
  const { ceiling, now } = context;
  const { job } = item.state;
  const dir = await attemptGroup(item);
  const [current, peak, cap, anonymous, stats, memory] = await Promise.all(
    dir
      ? [
          memoryCounter(dir, 'memory.current'),
          memoryCounter(dir, 'memory.peak'),
          memoryCounter(dir, 'memory.max'),
          anonymousMemory(dir),
          readCgroupStats(dir, '/'),
          readJobMemory(dir),
        ]
      : [null, null, null, null, null, null]
  );
  item.memoryPeak = Math.max(item.memoryPeak ?? 0, current ?? 0, peak ?? 0);
  const max =
    cap ?? Math.max(item.limits?.memoryMax ?? 0, job.memoryCeiling ?? ceiling);
  const estimate = job.memoryEstimate ?? Math.min(DEFAULT_JOB_MEMORY, max);
  return {
    ...jobLimit(item, { current, estimate, ceiling: max }, memory, context),
    id: job.id,
    projectId: job.projectId,
    title: job.title,
    provider: job.provider,
    model: item.state.model,
    effort: item.state.effort,
    accountId: job.accountId,
    leaseNode: job.leaseNode,
    startedAt: item.state.launchedAt,
    anonymous: cap === null ? null : anonymous,
    peak: item.memoryPeak,
    ramping: starting(item, current, now),
    progress: stats?.cpuUsec ?? null,
    priority: job.priority,
  };
};

/**
 * Account for local leases that are waiting for an earlier lease to stop.
 * @param {ExecutorRuntime} runtime - Local leases
 * @param {SampleContext} context - Shared by every job of this sample
 * @returns {Promise<{ id: string; projectId: string; title: string; provider: string; model: string | null; effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | null | undefined; accountId: string | null; leaseNode: string | null; startedAt: number | null; anonymous: number | null; peak: number; ramping: boolean; progress: number | null; priority: number; cache: number; paused: boolean; growth: number; held: boolean; stalled: boolean; softLimit: number | null; unreclaimable: number | null; growing: boolean; granted: number; current: number | null; estimate: number; ceiling: number; }[]>}
 * Entries that consume local capacity, including deferred leases.
 */
export const observeJobs = async (runtime, context) => {
  const { ceiling } = context;
  const deferred = [...runtime.deferred.values()];
  const jobs = await Promise.all(
    runtime.tracked.values().map(item => observeJob(item, context))
  );
  for (const job of deferred) {
    const before = runtime.tracked.get(job.id);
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
      softLimit: null,
      unreclaimable: null,
      granted: 0,
      growth: job.memoryCeiling ?? ceiling,
      cache: 0,
      held: false,
      stalled: false,
      progress: null,
      priority: job.priority,
      growing: false,
      ramping: !before || before.pid !== null || !before.stopping,
      paused: false,
    });
  }
  return jobs;
};

/**
 * Keep host accounting details out of the public job snapshot.
 * @param {Awaited<ReturnType<typeof observeJob>>} observation - Local sample
 * @returns {{ id: string; projectId: string; title: string; provider: string; model: string | null; effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | null | undefined; accountId: string | null; leaseNode: string | null; startedAt: number | null; peak: number; ramping: boolean; progress: number | null; priority: number; paused: boolean; growth: number; held: boolean; stalled: boolean; softLimit: number | null; unreclaimable: number | null; current: number | null; estimate: number; ceiling: number; }}
 * The fields safe to expose on the public node snapshot.
 */
export const publicJob = ({
  anonymous: _anonymous,
  growing: _growing,
  granted: _granted,
  cache: _cache,
  ...job
}) => job;

/** @typedef {ReturnType<typeof publicJob>} PoolJob */
