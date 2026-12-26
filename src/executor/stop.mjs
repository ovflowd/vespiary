import { join } from 'node:path';

import { writeFileAtomic } from '#core/atomic-write.mjs';
import { verifiedProcess, signalGroup } from '#core/proc.mjs';

import { KILL_SLACK_MS, STOP_FILE } from './constants.mjs';
import { readPid } from './job-files.mjs';
import { bestEffort, hold, track } from './runtime.mjs';

/** @import { ExecutorRuntime, StopReason, TrackedJob } from './types.d.ts' */

/**
 * Signals a process group only while its leader is still the process a pidfile
 * named: a pid can outlive its process (a reboot, a long downtime) and by now
 * lead someone else's group.
 *
 * @param {number} leader - The group's leader
 * @param {number | null | undefined} leaderStart - The leader's start time when
 * it was recorded
 * @param {NodeJS.Signals} signal - The signal to send
 * @returns {Promise<void>}
 */
const signalAlive = async (leader, leaderStart, signal) => {
  const alive = await verifiedProcess(leader, leaderStart);
  if (alive) {
    signalGroup(leader, signal);
  }
};

/**
 * In isolation or without a verified start time, the daemon leaves a stop
 * request the wrapper polls for (the wrapper escalates to SIGKILL itself, and
 * the unit's cgroup goes when the wrapper exits). Otherwise SIGTERM to the
 * wrapper (it forwards to the agent's group and writes the status), SIGKILL to
 * both after the grace.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 */
export const signalStop = (runtime, item) => {
  if (item.signalled) {
    return;
  }

  if (
    runtime.isolated ||
    item.state.wrapper ||
    (item.pid && !Number.isSafeInteger(item.pid.startTime))
  ) {
    item.signalled = true;
    const stopFile = join(runtime.paths.job(item.id).dir, STOP_FILE);
    void hold(
      runtime,
      bestEffort(
        runtime,
        { what: 'leave a stop request', jobId: item.id },
        () => writeFileAtomic(stopFile, `${item.stopping ?? 'ended'}\n`)
      )
    );

    return;
  }

  if (!item.pid) {
    return;
  }

  item.signalled = true;
  const { pid, startTime } = item.pid;
  void track(runtime, signalAlive(pid, startTime, 'SIGTERM'));
  /** Kills the wrapper and the agent it may have left. */
  const kill = async () => {
    await signalAlive(pid, startTime, 'SIGKILL');
    const info = await readPid(runtime.paths, item);
    if (info?.agentPid) {
      await signalAlive(info.agentPid, info.agentStartTime, 'SIGKILL');
    }
  };
  item.killTimer = setTimeout(
    () => void track(runtime, kill()),
    runtime.timings.cancelGraceMs + KILL_SLACK_MS
  );
  item.killTimer.unref();
};

/**
 * Stops a job for a reason, once: the first reason wins.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {StopReason} reason - Why it stops
 */
export const stopJob = (runtime, item, reason) => {
  if (item.stopping) {
    return;
  }

  item.stopping = reason;
  runtime.log.info({ jobId: item.id, reason }, 'stopping job');

  if (!item.finishing) {
    signalStop(runtime, item);
  }
};
