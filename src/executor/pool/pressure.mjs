import { raisedLimit, throttledLimit } from '../memory-policy.mjs';
import { saveState } from '../state.mjs';
import { controlJob, jobGroup, memoryCounter } from './cgroup.mjs';
import { POOL_REASON } from './reasons.mjs';

/** @import { ExecutorRuntime, TrackedJob } from '../types.d.ts' */
/** @import { PoolJob } from './observe.mjs' */
/** @import { PoolSnapshot } from './index.mjs' */

const ESCALATE_AFTER = 15_000;
const RECOVER_AFTER = 20_000;
const STARVED_AFTER = 60_000;

/**
 * Prefer low priority, then the largest memory users for reclaim or the least
 * CPU time spent for a pause.
 * @param {PoolJob[]} jobs - Eligible job samples
 * @param {boolean} pause - Select by progress
 * @returns {{ id: string; projectId: string; title: string; provider: string; model: string | null; effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | null | undefined; accountId: string | null; leaseNode: string | null; startedAt: number | null; peak: number; ramping: boolean; progress: number | null; priority: number; paused: boolean; growth: number; held: boolean; stalled: boolean; softLimit: number | null; unreclaimable: number | null; current: number | null; estimate: number; ceiling: number; }[]}
 * A new array, leaving the scheduler's original order intact.
 */
export const pressureOrder = (jobs, pause) =>
  jobs.toSorted(
    (a, b) =>
      a.priority - b.priority ||
      (pause
        ? (a.progress ?? Infinity) - (b.progress ?? Infinity) ||
          a.id.localeCompare(b.id)
        : (b.current ?? 0) - (a.current ?? 0) || a.id.localeCompare(b.id))
  );

/**
 * Thaw a job before clearing its persisted pause state.
 * @param {ExecutorRuntime} runtime - Local executor
 * @param {TrackedJob} item - Frozen attempt
 * @returns {Promise<boolean>}
 * True only when the pause state can be cleared after thawing.
 */
export const resumeMemoryJob = async (runtime, item) => {
  const since = item.state.memoryPausedAt;
  if (since === undefined || item.memoryControl) {
    return false;
  }
  item.memoryControl = true;
  try {
    const thawed = await controlJob(runtime, item, ['thaw']);
    if (!thawed) {
      return false;
    }
    delete item.state.memoryPausedAt;
    await saveState(runtime.paths, item);
    return true;
  } finally {
    item.memoryControl = false;
  }
};

/**
 * Detect a freezer request that reached the kernel before its caller timed out.
 * @param {TrackedJob} item - Attempt whose freeze was unconfirmed
 * @returns {Promise<boolean>} False when the request state cannot be read.
 */
const freezePending = async item => {
  if (!item.pid) {
    return false;
  }
  const dir = await jobGroup(item.pid.pid);
  if (!dir) {
    return false;
  }
  const requested = await memoryCounter(dir, 'cgroup.freeze');
  return requested !== 0;
};

/**
 * Persist intent before freezing so a daemon restart can safely thaw.
 * @param {ExecutorRuntime} runtime - Local executor
 * @param {TrackedJob} item - Eligible running job
 * @param {number} now - Current time
 */
const pauseJob = async (runtime, item, now) => {
  item.memoryControl = true;
  try {
    item.state.memoryPausedAt = now;
    await saveState(runtime.paths, item);
    if (!item.stopping && !item.finishing) {
      const frozen = await controlJob(runtime, item, ['freeze']);
      if (frozen) {
        return;
      }
      const pending = await freezePending(item);
      if (pending) {
        return;
      }
    }
    delete item.state.memoryPausedAt;
    await saveState(runtime.paths, item);
  } finally {
    item.memoryControl = false;
  }
};

/**
 * Thaw a job a previous daemon left frozen, before the pause limit stops it. If
 * that fails, the pause counts from now, so recovery still gets its turn.
 * @param {ExecutorRuntime} runtime - Local executor
 * @param {TrackedJob} item - Reattached attempt
 */
export const releaseMemoryPause = async (runtime, item) => {
  if (item.state.memoryPausedAt === undefined) {
    return;
  }
  const resumed = await resumeMemoryJob(runtime, item);
  if (!resumed) {
    item.state.memoryPausedAt = runtime.ctx.clock.now();
    await saveState(runtime.paths, item);
  }
};

/**
 * @param {ExecutorRuntime} runtime - Local executor
 * @param {TrackedJob} item - Attempt to limit
 * @param {number} high - New soft limit
 * @returns {Promise<boolean>}
 * True when the unit accepts the requested memory threshold.
 */
const setSoftLimit = (runtime, item, high) =>
  controlJob(runtime, item, ['set-property', `MemoryHigh=${high}`]);

/**
 * Take a grant out of the snapshot so the next lease cannot be promised it too.
 * @param {PoolSnapshot} snapshot - Current measurements
 * @param {PoolJob} job - Job whose limit was raised
 * @param {number} high - Its new soft limit
 */
const chargeGrant = (snapshot, job, high) => {
  const growth = Math.max(job.growth, high - (job.current ?? 0));
  const extra = growth - job.growth;
  Object.assign(job, { softLimit: high, growth, held: false });
  snapshot.reserved += extra;
  snapshot.poolFree = Math.max(0, snapshot.poolFree - extra);
  snapshot.free = Math.max(0, snapshot.free - extra);
  snapshot.growthRoom = Math.max(0, snapshot.growthRoom - extra);
};

/**
 * Raise one limit, and stop tracking it as lowered once the job has its
 * estimate back.
 * @param {ExecutorRuntime} runtime - Local executor
 * @param {TrackedJob} item - Attempt to raise
 * @param {PoolSnapshot} snapshot - Current measurements
 * @param {PoolJob} job - Its sample
 */
const raiseLimit = async (runtime, item, snapshot, job) => {
  const high = raisedLimit(job, snapshot.growthRoom);
  if (high !== null) {
    const raised = await setSoftLimit(runtime, item, high);
    if (!raised) {
      return;
    }
    chargeGrant(snapshot, job, high);
    item.state.memoryRaisedAt = snapshot.at;
  }
  const enough =
    (job.softLimit ?? Infinity) >= Math.min(job.estimate, job.ceiling);
  const restored = item.state.memoryThrottled && !job.held && enough;
  if (restored) {
    delete item.state.memoryThrottled;
  }
  // Finishing deletes the state file, which a late save would bring back.
  if ((high !== null || restored) && !item.finishing) {
    await saveState(runtime.paths, item);
  }
};

/**
 * Jobs this daemon can throttle or freeze right now.
 * @param {ExecutorRuntime} runtime - Local executor
 * @param {PoolSnapshot} snapshot - Current measurements
 * @returns {{ id: string; projectId: string; title: string; provider: string; model: string | null; effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | null | undefined; accountId: string | null; leaseNode: string | null; startedAt: number | null; peak: number; ramping: boolean; progress: number | null; priority: number; paused: boolean; growth: number; held: boolean; stalled: boolean; softLimit: number | null; unreclaimable: number | null; current: number | null; estimate: number; ceiling: number; }[]}
 * Jobs with a currently controllable local launcher.
 */
const eligibleJobs = (runtime, snapshot) =>
  snapshot.jobs.filter(job => {
    const item = runtime.tracked.get(job.id);
    const controllable =
      item?.state.launcher === 'systemd' ||
      (item?.state.launcher === 'isolated' && runtime.poolGroup?.broker);
    return (
      item &&
      controllable &&
      !item.finishing &&
      !item.stopping &&
      !job.paused &&
      !job.ramping &&
      job.current !== null
    );
  });

/**
 * Lower every limit that leaves room below it, largest job first. All in one
 * pass, since a job can grow by gigabytes before the next one. A lowered limit
 * stays as it is until it was raised again.
 * @param {ExecutorRuntime} runtime - Local executor
 * @param {PoolJob[]} jobs - Units safe to throttle
 * @param {number} [share] - Bytes each may still take in a shortage
 * @returns {Promise<boolean>} True when a limit was lowered
 */
const tightenLimits = async (runtime, jobs, share) => {
  let tightened = false;
  for (const job of pressureOrder(jobs, false)) {
    const item = runtime.tracked.get(job.id);
    const high = throttledLimit(job, share);
    const lowered =
      item?.state.memoryThrottled && item.state.memoryRaisedAt === undefined;
    if (!item || lowered || high === null) {
      continue;
    }
    const set = await setSoftLimit(runtime, item, high);
    if (!set) {
      continue;
    }
    tightened = true;
    job.softLimit = high;
    item.state.memoryThrottled = true;
    delete item.state.memoryRaisedAt;
    // Finishing deletes the state file, which a late save would bring back.
    if (!item.finishing) {
      await saveState(runtime.paths, item);
    }
  }
  return tightened;
};

/**
 * Freeze the job that loses the least, unless one is frozen already or nobody
 * else would gain from it.
 * @param {ExecutorRuntime} runtime - Local executor
 * @param {PoolSnapshot} snapshot - Current measurements
 * @param {PoolJob[]} jobs - Candidates
 */
const pauseLeast = async (runtime, snapshot, jobs) => {
  const least = pressureOrder(jobs, true)[0];
  const victim = least && runtime.tracked.get(least.id);
  if (!victim || jobs.length < 2 || snapshot.jobs.some(job => job.paused)) {
    return;
  }
  await pauseJob(runtime, victim, snapshot.at);
  least.paused = victim.state.memoryPausedAt !== undefined;
};

/**
 * Raise the limit of jobs it holds back, as far as there is room. Limits
 * lowered in a shortage wait for a sustained healthy reading, and get back what
 * they do not need yet only when no other job is starved.
 * @param {ExecutorRuntime} runtime - Local executor
 * @param {PoolSnapshot} snapshot - Current measurements
 * @param {boolean} settled - The shortage has been over for long enough
 * @returns {Promise<PoolJob[]>} Jobs stalled at a limit there is no room to raise
 */
const raiseLimits = async (runtime, snapshot, settled) => {
  const jobs = pressureOrder(snapshot.jobs, false)
    .toReversed()
    .flatMap(job => {
      const item = runtime.tracked.get(job.id);
      return item && !item.stopping && !item.finishing ? [{ job, item }] : [];
    });
  const [held = [], free = []] = [true, false].map(state =>
    jobs.filter(({ job }) => job.held === state)
  );
  for (const { job, item } of held) {
    if (settled || !item.state.memoryThrottled) {
      await raiseLimit(runtime, item, snapshot, job);
    }
  }
  const starved = held
    .map(({ job }) => job)
    .filter(
      job =>
        job.held &&
        job.stalled &&
        raisedLimit(job, snapshot.growthRoom) === null
    );
  if (settled && starved.length === 0) {
    for (const { job, item } of free) {
      if (item.state.memoryThrottled) {
        await raiseLimit(runtime, item, snapshot, job);
      }
    }
  }
  return starved;
};

/**
 * Jobs stalled at their limits without room for any of them would wait for each
 * other until their timeouts, with the host reserve intact and so no pressure.
 * Take back what other jobs do not use, then freeze one of the stalled jobs: its
 * pause limit frees the memory the rest needs.
 * @param {ExecutorRuntime} runtime - Local executor
 * @param {PoolSnapshot} snapshot - Current measurements
 * @param {PoolJob[]} starved - Jobs stalled at a limit that cannot be raised
 * @returns {Promise<boolean>} True while frozen jobs must stay frozen
 */
const relieveStarved = async (runtime, snapshot, starved) => {
  if (starved.length === 0) {
    delete runtime.memoryStarvedSince;
    return false;
  }
  runtime.memoryStarvedSince ??= snapshot.at;
  const waited = snapshot.at - runtime.memoryStarvedSince;
  if (waited < ESCALATE_AFTER) {
    return false;
  }
  const eligible = eligibleJobs(runtime, snapshot);
  const tightened = await tightenLimits(
    runtime,
    eligible.filter(job => !job.held)
  );
  if (waited < STARVED_AFTER) {
    return false;
  }
  if (!tightened) {
    await pauseLeast(
      runtime,
      snapshot,
      eligible.filter(job => starved.includes(job))
    );
  }
  return true;
};

/**
 * Restore work after a sustained healthy reading window, thawing one job at a
 * time.
 * @param {ExecutorRuntime} runtime - Local executor
 * @param {PoolSnapshot} snapshot - Current measurements
 */
const recover = async (runtime, snapshot) => {
  delete runtime.memoryPressureSince;
  runtime.memoryHealthySince ??= snapshot.at;
  const settled = snapshot.at - runtime.memoryHealthySince >= RECOVER_AFTER;
  const starved = await raiseLimits(runtime, snapshot, settled);
  const locked = await relieveStarved(runtime, snapshot, starved);
  if (!settled || locked) {
    return;
  }
  const paused = [...runtime.tracked.values()]
    .filter(item => item.state.memoryPausedAt !== undefined && !item.stopping)
    .toSorted((a, b) => b.state.job.priority - a.state.job.priority)[0];
  if (paused) {
    const resumed = await resumeMemoryJob(runtime, paused);
    if (resumed) {
      runtime.memoryHealthySince = snapshot.at;
      const view = snapshot.jobs.find(job => job.id === paused.id);
      if (view) {
        view.paused = false;
      }
      snapshot.reason = POOL_REASON.resuming;
    }
  }
};

/**
 * Stop admission, tighten soft limits and freeze only after pressure persists.
 * @param {ExecutorRuntime} runtime - Local executor
 * @param {PoolSnapshot} snapshot - Current measurements
 */
export const relievePressure = async (runtime, snapshot) => {
  if (!snapshot.pressure) {
    await recover(runtime, snapshot);
    if (snapshot.jobs.some(job => job.paused)) {
      snapshot.reason ??= POOL_REASON.paused;
    }
    return;
  }
  delete runtime.memoryHealthySince;
  runtime.memoryPressureSince ??= snapshot.at;
  const eligible = eligibleJobs(runtime, snapshot);
  // Half of what is left stays free for the host while jobs run into their limits.
  const share = snapshot.left / 2 / Math.max(1, eligible.length);
  const tightened = await tightenLimits(runtime, eligible, share);
  if (
    !tightened &&
    snapshot.at - runtime.memoryPressureSince >= ESCALATE_AFTER
  ) {
    await pauseLeast(runtime, snapshot, eligible);
  }
};
