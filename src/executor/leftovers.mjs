import { setTimeout as sleep } from 'node:timers/promises';

import { isProcessAlive } from '#core/proc.mjs';
import { listProcesses } from '#core/process-tree.mjs';

import { carrying } from './job-activity.mjs';
import { reap } from './reap.mjs';
import { bestEffort } from './runtime.mjs';

/** @import { ExecutorRuntime, JobStatus, ProcStat, TrackedJob } from './types.d.ts' */

const POLL_MS = 100;

/** How long a killed process may take to be gone. */
const KILLED_MS = 2000;

/**
 * This process and the ones it descends from, which are never a job's to end.
 *
 * @param {ProcStat[]} listed - Every process on the host
 * @returns {Set<number>} Their pids
 */
const ownLine = listed => {
  const parents = new Map(listed.map(stat => [stat.pid, stat.ppid]));
  /** @type {Set<number>} */
  const line = new Set();
  for (let pid = process.pid; pid > 0 && !line.has(pid);) {
    line.add(pid);
    pid = parents.get(pid) ?? 0;
  }

  return line;
};

/**
 * Signals each process that is still the one that was listed.
 *
 * @param {ProcStat[]} left - The processes
 * @param {NodeJS.Signals | 0} signal - The signal, or 0 only to look
 * @returns {Promise<ProcStat[]>} Those that still run
 */
const signalEach = async (left, signal) => {
  /** @type {ProcStat[]} */
  const running = [];
  for (const stat of left) {
    const alive = await isProcessAlive(stat.pid, stat.startTime);
    if (!alive) {
      continue;
    }
    try {
      process.kill(stat.pid, signal);
      running.push(stat);
    } catch {
      // Gone since, or not this user's to signal.
    }
  }

  return running;
};

/**
 * Waits until the processes are gone, for a time.
 *
 * @param {ProcStat[]} left - The processes
 * @param {number} limitMs - How long to wait at most
 * @returns {Promise<ProcStat[]>} Those that still run
 */
const untilGone = async (left, limitMs) => {
  const until = performance.now() + limitMs;
  let running = left;
  while (running.length && performance.now() < until) {
    await sleep(POLL_MS);
    running = await signalEach(running, 0);
  }

  return running;
};

/**
 * The processes of this attempt that run apart from its wrapper and agent:
 * they carry the job's id and started after its wrapper.
 *
 * @param {TrackedJob} item - The job
 * @returns {Promise<ProcStat[]>} Them, never the daemon or what started it
 */
const leftovers = async item => {
  const listed = await listProcesses();
  const own = ownLine(listed);
  const carried = await carrying(listed, item);

  return carried.filter(
    stat => stat.pid !== item.pid?.pid && !own.has(stat.pid)
  );
};

/**
 * Ends what a job that hung or whose wrapper died left running outside its
 * process group, before its attempt counts as failed: the next attempt gets the
 * same worktree and must be alone in it. With an agent user nothing of the job
 * runs any more by now. A user's systemd leaves such processes up to 90 seconds,
 * so they are found by the job's id there too, which they inherited.
 * They get the time a cancelled agent gets to end, then they are killed.
 * Without a verified start of the job's wrapper nothing is ended: an earlier
 * attempt's processes could not be told from this one's.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job, whose wrapper has ended
 * @param {{ died?: boolean }} [wrapper] - Whether it died without a status
 * @returns {Promise<void>}
 */
export const endLeftovers = async (runtime, item, { died = false } = {}) => {
  const again = item.stopping === 'stalled' || (died && !item.stopping);
  if (
    !again ||
    item.state.launcher === 'isolated' ||
    !Number.isSafeInteger(item.pid?.startTime)
  ) {
    return;
  }

  const found = await leftovers(item);
  const asked = await signalEach(found, 'SIGTERM');
  if (!asked.length) {
    return;
  }
  runtime.log.warn(
    { jobId: item.id, pids: asked.map(stat => stat.pid) },
    'the stopped job left processes outside its process group: ending them'
  );
  const deaf = await untilGone(asked, runtime.timings.cancelGraceMs);
  const killed = await signalEach(deaf, 'SIGKILL');
  const left = await untilGone(killed, KILLED_MS);
  if (left.length) {
    runtime.log.warn(
      { jobId: item.id, pids: left.map(stat => stat.pid) },
      'processes of the stopped job could not be ended'
    );
  }
};

/**
 * Stops what the agent left once it exited: the process groups of a wrapper
 * that died without a status, then what is left outside them.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {JobStatus | null} status - Its status, or null when the wrapper died
 * without one
 * @returns {Promise<void>}
 */
export const stopLeft = async (runtime, item, status) => {
  if (!status) {
    await reap(runtime, item);
  }
  await bestEffort(
    runtime,
    { what: 'end what the job left running', jobId: item.id },
    () => endLeftovers(runtime, item, { died: !status })
  );
};
