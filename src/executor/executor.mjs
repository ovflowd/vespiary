import { every, withTimeout } from '#core/schedule.mjs';

import { ownJobCapacity } from './capacity.mjs';
import { warnSigningIdentity } from './commit-signing.mjs';
import { STOP_DRAIN_MS } from './constants.mjs';
import { diskProblemOf } from './disk-room.mjs';
import { watchExhaustion } from './exhaustion.mjs';
import { reportOldUnit } from './job-end.mjs';
import { retryUsage } from './job-usage.mjs';
import { fill, release, tick } from './leasing.mjs';
import { heartbeat, monitor } from './monitor.mjs';
import { resumeMemoryJob } from './pool/pressure.mjs';
import { tryReady } from './readiness.mjs';
import { createRuntime, hold } from './runtime.mjs';
import { probeStart } from './start-probe.mjs';
import { stopJob } from './stop.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/**
 * @import {
 *   Executor,
 *   ExecutorOptions,
 *   ExecutorRuntime,
 *   ExecutorStatus,
 *   LauncherKind,
 *   StartProbe,
 *   TrackedJob,
 * } from './types.d.ts'
 */

/** Queue and settings events that may make work available. */
const FILL_EVENTS = [
  'job.queued',
  'job.requeued',
  'settings.changed',
  'node.draining',
  'node.capabilities',
];

/**
 * Subscribes to the events the executor reacts to: new work, and cancelled
 * jobs.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @returns {(() => void)[]} The unsubscribe functions
 */
const subscribe = runtime => {
  const { events } = runtime.ctx;
  const unsubscribes = FILL_EVENTS.map(pattern =>
    events.on(pattern, () => void hold(runtime, fill(runtime)))
  );
  const onCancelled = events.on('job.cancelled', event => {
    const id = String(event.data.jobId ?? event.subjectId);
    runtime.deferred.delete(id);
    const item = runtime.tracked.get(id);
    if (item) {
      stopJob(runtime, item, 'cancelled');
    }
  });

  return [...unsubscribes, onCancelled];
};

/**
 * Starts the executor's timers: scheduling, heartbeats and the monitor. `stop()`
 * waits for a run already going: a monitor check that outlived it could still
 * finish a job while the daemon shuts its store down.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @returns {NodeJS.Timeout[]} The timers
 */
const schedule = runtime => {
  const { pollMs, heartbeatMs, monitorMs } = runtime.timings;
  /**
   * Logs a failed run of a scheduled task; the next tick tries again.
   *
   * @param {unknown} error - What it threw
   * @returns {void}
   */
  const onError = error =>
    runtime.log.warn({ err: error }, 'executor task failed');

  return [
    every(pollMs, () => hold(runtime, tick(runtime)), onError),
    every(heartbeatMs, () => hold(runtime, heartbeat(runtime)), onError),
    every(monitorMs, () => hold(runtime, monitor(runtime)), onError),
    every(heartbeatMs, () => hold(runtime, watchExhaustion(runtime)), onError),
    every(heartbeatMs, () => hold(runtime, retryUsage(runtime)), onError),
  ];
};

/**
 * Waits until no background work is left, including work that what it waited
 * for started (a monitor check that finishes a job).
 *
 * @param {Set<Promise<unknown>>} inflight - The work in flight
 * @returns {Promise<void>}
 */
const drain = async inflight => {
  while (inflight.size > 0) {
    await Promise.allSettled(inflight);
  }
};

/**
 * The launcher new jobs get, for the status route.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @returns {LauncherKind | null} The launcher, or null before the first launch
 * decided it
 */
const launcherName = runtime => {
  if (runtime.isolated) {
    return 'isolated';
  }

  if (runtime.flags.systemd === null) {
    return null;
  }

  return runtime.flags.systemd ? 'systemd' : 'detached';
};

/**
 * A snapshot of the executor for the status route and the metrics module.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @returns {Promise<ExecutorStatus>} Readiness, capacity, launcher and the jobs
 * in flight
 */
const statusOf = async runtime => {
  const own = await ownJobCapacity(runtime.ctx);

  return {
    nodeId: runtime.ctx.nodeId,
    ready: runtime.flags.ready,
    notReady: runtime.flags.notReady,
    diskProblem: diskProblemOf(runtime.ctx.nodeId) || null,
    capacity: own.limit ?? 0,
    jobCapacity: own,
    launcher: launcherName(runtime),
    jobs: runtime.tracked
      .values()
      .map(item => ({
        id: item.id,
        provider: item.state.job.provider,
        phase: item.state.phase,
        pid: item.pid?.pid ?? null,
        agentPid: item.pid?.agentPid ?? null,
        stopping: item.stopping,
        worktree: item.state.workspace?.cwd ?? null,
        launcher: item.state.launcher,
      }))
      .toArray(),
    deferred: [...runtime.deferred.keys()],
  };
};

/**
 * Leases jobs for this node, runs each through the detached exec wrapper, and
 * reattaches to them after a restart.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {ExecutorOptions} [options] - Timings, the wrapper command, the API
 * URL, environment and isolation
 * @returns {Executor} The executor, not yet started
 */
export const createExecutor = (ctx, options = {}) => {
  const runtime = createRuntime(ctx, options, {
    /**
     * Frees a finished job's slot.
     *
     * @param {TrackedJob} item - The job
     * @returns {void}
     */
    release: item => release(runtime, item),
  });
  const { flags, tracked, deferred, inflight } = runtime;
  /** @type {NodeJS.Timeout[]} */
  let timers = [];
  /** @type {(() => void)[]} */
  let unsubscribes = [];

  return {
    /**
     * Starts leasing: subscribes to queue events, starts the timers and gets
     * ready (reattaching to the jobs this node held).
     *
     * @returns {Promise<void>}
     */
    async start() {
      if (flags.running) {
        return;
      }

      flags.running = true;
      void warnSigningIdentity(runtime);
      void hold(runtime, reportOldUnit(runtime));
      unsubscribes = subscribe(runtime);
      timers = schedule(runtime);
      await tryReady(runtime);

      if (flags.ready) {
        void hold(runtime, fill(runtime));
      }
    },

    /**
     * Stops scheduling and waits for the work in flight. Running agents keep
     * running: the next start reattaches to them, and finishes those that ended
     * in between.
     *
     * @returns {Promise<void>}
     */
    async stop() {
      flags.running = false;
      flags.ready = false;
      timers.forEach(clearInterval);
      unsubscribes.forEach(unsubscribe => unsubscribe());
      [timers, unsubscribes] = [[], []];
      await withTimeout(drain(inflight), STOP_DRAIN_MS);

      for (const item of tracked.values()) {
        if (item.state.memoryPausedAt !== undefined) {
          await resumeMemoryJob(runtime, item);
        }
        item.resourceWatch?.abort();
        clearTimeout(item.killTimer ?? undefined);
      }

      tracked.clear();
      deferred.clear();
    },

    /**
     * Snapshot for the status route and the metrics module.
     *
     * @returns {Promise<ExecutorStatus>} Readiness, capacity, launcher and the
     * jobs in flight
     */
    status() {
      return statusOf(runtime);
    },

    /**
     * Tries what a job needs on this node, for `vespiary doctor`.
     *
     * @returns {Promise<StartProbe>} What does not work
     */
    probe() {
      return hold(runtime, probeStart(runtime));
    },

    /**
     * Runs one scheduling pass now (tests, `job.queued` bursts).
     *
     * @returns {Promise<void>}
     */
    poke() {
      return hold(runtime, tick(runtime));
    },

    /**
     * Checks running jobs now (tests).
     *
     * @returns {Promise<void>}
     */
    check() {
      return hold(runtime, monitor(runtime));
    },

    /**
     * Renews every lease now (tests).
     *
     * @returns {Promise<void>}
     */
    beat() {
      return hold(runtime, heartbeat(runtime));
    },
  };
};
