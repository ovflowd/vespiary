import { setTimeout as sleep } from 'node:timers/promises';

import { verifiedProcess, signalGroup } from '#core/proc.mjs';

import { REAP_POLL_MS } from './constants.mjs';
import { readPid } from './job-files.mjs';

/** @import { ExecutorRuntime, TrackedJob } from './types.d.ts' */

/**
 * The process groups a wrapper may have left: its own and the agent's.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @returns {Promise<[number, number | null | undefined][]>} Each group leader's
 * pid and start time
 */
const leftGroups = async (runtime, item) => {
  const fromFile = await readPid(runtime.paths, item);
  const info = fromFile ?? item.pid;
  if (!info) {
    return [];
  }

  /** @type {[number, number | null | undefined][]} */
  const groups = [[info.pid, info.startTime]];
  if (info.agentPid) {
    groups.push([info.agentPid, info.agentStartTime]);
  }

  return groups;
};

/**
 * The group leaders still running.
 *
 * @param {[number, number | null | undefined][]} groups - Each leader's pid and
 * start time
 * @param {NodeJS.Signals} [signal] - Send immediately after verification
 * @returns {Promise<number[]>} The pids of those alive
 */
const aliveLeaders = async (groups, signal) => {
  /** @type {number[]} */
  const alive = [];
  for (const [pid, start] of groups) {
    const up = await verifiedProcess(pid, start);
    if (up) {
      if (signal) {
        signalGroup(pid, signal);
      }
      alive.push(pid);
    }
  }

  return alive;
};

/**
 * The wrapper is gone without a status: whatever it started may still run.
 * SIGTERM to each process group, SIGKILL after the grace. Isolated, the agent
 * launcher's unit stops what its wrapper leaves behind.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @returns {Promise<void>}
 */
export const reap = async (runtime, item) => {
  if (runtime.isolated) {
    return;
  }

  const groups = await leftGroups(runtime, item);
  let left = await aliveLeaders(groups, 'SIGTERM');
  if (left.length === 0) {
    return;
  }

  runtime.log.warn(
    { jobId: item.id, pids: left },
    'the wrapper died without a status: stopping what it left running'
  );

  const { cancelGraceMs } = runtime.timings;
  for (
    let waited = 0;
    waited < cancelGraceMs && left.length > 0;
    waited += REAP_POLL_MS
  ) {
    await sleep(REAP_POLL_MS);
    left = await aliveLeaders(groups);
  }

  if (left.length > 0) {
    await aliveLeaders(groups, 'SIGKILL');
  }
};
