import { controlJob, jobGroup, memoryCounter } from './pool-cgroup.mjs';
import { saveState } from './state.mjs';

/** @import { ExecutorRuntime, TrackedJob } from './types.d.ts' */
/** @import { PoolJob, PoolSnapshot } from './pool.mjs' */

const ESCALATE_AFTER = 15_000;
const RECOVER_AFTER = 20_000;

/**
 * Prefer low priority, then the largest memory users for reclaim or the least
 * CPU time spent for a pause.
 * @param {PoolJob[]} jobs - Eligible job samples
 * @param {boolean} pause - Select by progress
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
 * Restore work one job at a time after a sustained healthy reading window.
 * @param {ExecutorRuntime} runtime - Local executor
 * @param {PoolSnapshot} snapshot - Current measurements
 */
const recover = async (runtime, snapshot) => {
  delete runtime.memoryPressureSince;
  runtime.memoryHealthySince ??= snapshot.at;
  if (snapshot.at - runtime.memoryHealthySince < RECOVER_AFTER) {
    return;
  }
  const items = [...runtime.tracked.values()];
  const paused = items
    .filter(item => item.state.memoryPausedAt !== undefined && !item.stopping)
    .toSorted((a, b) => b.state.job.priority - a.state.job.priority)[0];
  const throttled = items.find(
    item => item.state.memoryThrottled && !item.stopping && !item.finishing
  );
  if (throttled) {
    const sample = snapshot.jobs.find(job => job.id === throttled.id);
    const high = throttled.state.job.memoryEstimate ?? sample?.ceiling;
    const restored = await controlJob(runtime, throttled, [
      'set-property',
      `MemoryHigh=${high ?? 'infinity'}`,
    ]);
    if (restored) {
      delete throttled.state.memoryThrottled;
      await saveState(runtime.paths, throttled);
    }
  }
  if (paused) {
    const resumed = await resumeMemoryJob(runtime, paused);
    if (resumed) {
      runtime.memoryHealthySince = snapshot.at;
      const view = snapshot.jobs.find(job => job.id === paused.id);
      if (view) {
        view.paused = false;
      }
      snapshot.reason = 'Job resuming';
    }
  }
};

/**
 * Give reclaim a chance before freezing a process.
 * @param {ExecutorRuntime} runtime - Local executor
 * @param {PoolJob[]} eligible - Units safe to throttle
 */
const throttleLargest = async (runtime, eligible) => {
  const heaviest = pressureOrder(eligible, false).find(
    job => !runtime.tracked.get(job.id)?.state.memoryThrottled
  );
  const item = heaviest && runtime.tracked.get(heaviest.id);
  if (!item || !heaviest) {
    return false;
  }

  const high = Math.max(
    1,
    Math.floor(Math.min(heaviest.estimate, heaviest.current ?? 0) * 0.75)
  );
  const set = await controlJob(runtime, item, [
    'set-property',
    `MemoryHigh=${high}`,
  ]);
  if (set) {
    item.state.memoryThrottled = true;
    await saveState(runtime.paths, item);
    return true;
  }
  return false;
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
      snapshot.reason ??= 'Paused for memory';
    }
    return;
  }
  delete runtime.memoryHealthySince;
  runtime.memoryPressureSince ??= snapshot.at;
  const eligible = snapshot.jobs.filter(job => {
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
  const tightened = await throttleLargest(runtime, eligible);
  if (tightened) {
    return;
  }
  if (
    snapshot.at - runtime.memoryPressureSince < ESCALATE_AFTER ||
    eligible.length < 2 ||
    snapshot.jobs.some(job => job.paused)
  ) {
    return;
  }
  const least = pressureOrder(eligible, true)[0];
  const victim = least && runtime.tracked.get(least.id);
  if (!victim) {
    return;
  }
  await pauseJob(runtime, victim, snapshot.at);
  least.paused = victim.state.memoryPausedAt !== undefined;
};
