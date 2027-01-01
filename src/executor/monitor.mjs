import { MINUTE_MS } from '#core/constants.mjs';
import { hasErrorCode, isTokenRefusal } from '#core/errors.mjs';
import { lstatOrNull } from '#core/fs.mjs';
import { isProcessAlive } from '#core/proc.mjs';

import { keepLoginsCurrent } from './account-lending.mjs';
import {
  CHECK_WAIT_MAX_MS,
  NO_PID_GRACE_MS,
  SETUP_TIMEOUT_MS,
} from './constants.mjs';
import { finish } from './finish.mjs';
import { lazyProcesses } from './job-activity.mjs';
import { readPid, readStatus, waitsForChecks } from './job-files.mjs';
import { syncUsage } from './job-usage.mjs';
import { noteStart } from './launch-breaker.mjs';
import { resumeMemoryJob } from './pool/pressure.mjs';
import { bestEffort, track } from './runtime.mjs';
import { alert } from './save-branch.mjs';
import { lookForStall, lookForStarts } from './stall.mjs';
import { saveState } from './state.mjs';
import { signalStop, stopJob } from './stop.mjs';

/** @import { ExecJob, ExecutorRuntime, TrackedJob } from './types.d.ts' */

/** @typedef {{ sentAt: number, answer: Promise<{ leaseTtlMs?: number }> }} Renewal When a lease was asked for, and what the queue says */

/** How long a status that does not count is left alone: reading it takes time. */
const STATUS_RETRY_MS = 10_000;

/**
 * Whether the job's lease counts as held: it is neither settled nor known lost.
 *
 * @param {TrackedJob} item - The job
 * @returns {boolean} True while the lease must be renewed
 */
const holdsLease = item => !item.settled && item.stopping !== 'lost';

/**
 * Stops a job whose lease was not renewed in time, before another node can take
 * it.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {number} now - The clock's time
 */
const enforceFence = (runtime, item, now) => {
  const sinceMs = now - item.renewedAt;
  if (
    !holdsLease(item) ||
    sinceMs <= runtime.timings.fenceAfterMs(item.state.job.leaseTtlMs)
  ) {
    return;
  }

  runtime.log.warn(
    { jobId: item.id, sinceMs },
    'lease not renewed in time: stopping the job before another node can take it'
  );
  stopJob(runtime, item, 'lost');
};

/**
 * Finishes a job that ended, unless the executor is stopping: `stop()` may
 * already have waited for its work, and the next start finishes the job
 * instead.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 */
const finishEnded = (runtime, item) => {
  if (runtime.flags.running) {
    void track(runtime, finish(runtime, item));
  }
};

/**
 * Let a stopped wrapper process the cancellation even if it was frozen.
 * @param {ExecutorRuntime} runtime - Local executor
 * @param {TrackedJob} item - Job being monitored
 */
const continueStop = async (runtime, item) => {
  if (item.state.memoryPausedAt !== undefined && item.stopping) {
    await resumeMemoryJob(runtime, item);
  }
  if (item.stopping) {
    signalStop(runtime, item);
  }
};

/**
 * The job's deadline, which stands still while it waits for its turn to run
 * checks. Only the start and the end of a wait are saved, so a restart in
 * between loses none of it.
 *
 * @param {ExecutorRuntime} runtime - Local executor
 * @param {TrackedJob} item - Job being monitored
 * @param {number} now - Current time
 * @returns {Promise<number | null>} When its time is up, once it counts
 */
const deadlineOf = async (runtime, item, now) => {
  const { state } = item;
  if (state.timeoutAt === null) {
    return null;
  }

  const waits = await waitsForChecks(runtime.paths, item);
  const from = state.checkWaitFrom;
  const waited = state.checkWaitedMs ?? 0;
  const held =
    from === undefined ? 0 : Math.min(now - from, CHECK_WAIT_MAX_MS - waited);
  if (waits === (from !== undefined)) {
    return state.timeoutAt + held;
  }

  state.timeoutAt += held;
  state.checkWaitedMs = waited + held;
  state.checkWaitFrom = waits ? now : undefined;
  await saveState(runtime.paths, item);

  return state.timeoutAt;
};

/**
 * Keep the job deadline and bound pauses even while pressure persists.
 * @param {ExecutorRuntime} runtime - Local executor
 * @param {TrackedJob} item - Job being monitored
 * @param {{ now: number, timeoutAt: number | null }} time - Current time, and
 * the job's deadline
 */
const enforceTimeout = (runtime, item, { now, timeoutAt }) => {
  const { memoryPausedAt } = item.state;
  const deadlineExpired = timeoutAt !== null && now >= timeoutAt;
  const pauseExpired =
    memoryPausedAt !== undefined && now - memoryPausedAt >= MINUTE_MS;
  if (item.stopping) {
    return;
  }
  if (deadlineExpired) {
    stopJob(runtime, item, 'timeout');
  } else if (pauseExpired) {
    stopJob(runtime, item, 'memory-pause');
  }
};

/**
 * Whether the agent runs, so its timeout counts: at the latest once setup had
 * its time, if the pid file is not to be believed or cannot be read.
 *
 * @param {TrackedJob} item - The job
 * @param {number} now - The clock's time
 * @returns {boolean} True once it does
 */
const agentStarted = ({ pid, state, unreadable }, now) =>
  Boolean(pid?.agentPid) ||
  ((state.wrapper !== undefined || unreadable !== undefined) &&
    now - (state.launchedAt ?? now) > SETUP_TIMEOUT_MS + MINUTE_MS);

/**
 * The status of a job that ended. Any job of the agent user can put something
 * else in its place, so one that does not count is not read again every second.
 * A wrapper that wrote its own over it exits, which ends the job as well.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {number} now - The clock's time
 * @returns {ReturnType<typeof readStatus>} The status, or null while it runs
 */
const endStatus = async (runtime, item, now) => {
  const written = await lstatOrNull(runtime.paths.job(item.id).status);
  if (!written || now < (item.nextStatusAt ?? 0)) {
    return null;
  }

  item.nextStatusAt = now + STATUS_RETRY_MS;

  return readStatus(runtime.paths, item);
};

/**
 * Checks a launched job: picks up the agent's pid, starts its timeout once the
 * agent runs, finishes it once it exited, and stops it once the timeout passed.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {number} now - The clock's time
 * @returns {Promise<void>}
 */
const checkLaunched = async (runtime, item, now) => {
  if (!item.pid?.agentPid) {
    const info = await readPid(runtime.paths, item);
    item.pid = info ?? item.pid;
    if (info?.agentPid) {
      await noteStart(runtime);
    }
  }

  if (!item.pid) {
    if (now - (item.state.launchedAt ?? now) > NO_PID_GRACE_MS) {
      finishEnded(runtime, item);
    }

    return;
  }

  if (item.state.timeoutAt === null && agentStarted(item, now)) {
    item.state.timeoutAt = now + item.state.timeoutMin * MINUTE_MS;
    await saveState(runtime.paths, item);
  }

  const status = await endStatus(runtime, item, now);
  if (status) {
    finishEnded(runtime, item);

    return;
  }

  const alive = await isProcessAlive(item.pid.pid, item.pid.startTime);
  if (!alive) {
    finishEnded(runtime, item);

    return;
  }

  syncUsage(runtime, item, now);
  const timeoutAt = await deadlineOf(runtime, item, now);
  enforceTimeout(runtime, item, { now, timeoutAt });
  await continueStop(runtime, item);
  if (item.stopping && item.state.wrapper) {
    // What stops it must not depend on files or processes of the agent user.
    finishEnded(runtime, item);
  }
};

/**
 * Tells the owner once that the daemon cannot read a file of a job, which it
 * then does without.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @returns {Promise<void>}
 */
const reportUnreadable = async (runtime, item) => {
  if (!item.unreadable || item.unreadableReported) {
    return;
  }

  item.unreadableReported = true;
  const { nodeName } = runtime.ctx.config.cluster;
  await alert(
    runtime,
    item.id,
    `Job ${item.id}: Vespiary cannot read its ${item.unreadable} on ${nodeName}. A program there, such as another job, may have changed it. The job's time limit and a cancel still work, and other jobs go on. If its status.json stays unreadable, it ends without a result.`,
    'security'
  );
};

/**
 * Checks every running job once: lease fences, exits, timeouts, jobs that hang
 * or never start and the logins they share with their accounts. A job that
 * cannot be checked does not hold up the ones after it.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @returns {Promise<void>}
 */
export const monitor = async runtime => {
  const now = runtime.ctx.clock.now();
  const processes = lazyProcesses();
  for (const item of runtime.tracked.values()) {
    enforceFence(runtime, item, now);

    if (!item.finishing && item.state.phase === 'launched') {
      const step = { what: 'check the job', jobId: item.id };
      await bestEffort(runtime, step, async () => {
        await checkLaunched(runtime, item, now);
        await reportUnreadable(runtime, item);
      });
    }
    lookForStall(runtime, item, { now, processes });
  }
  lookForStarts(runtime, now);
  await keepLoginsCurrent(runtime);
};

/**
 * Whether a renewal failed because the lease is gone for good: it went
 * elsewhere, or the primary refused the node token, as it does once the node
 * is removed. After any other failure the fence decides.
 *
 * @param {unknown} error - What the renewal threw
 * @returns {boolean} True when no later renewal can succeed
 */
const isLeaseLost = error =>
  hasErrorCode(error, 'E_CONFLICT') || isTokenRefusal(error);

/**
 * Renews one job's lease. A lost lease stops the job.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {Renewal} renewal - Its answer
 * @returns {Promise<void>}
 */
const renew = async (runtime, item, { sentAt, answer }) => {
  try {
    const beat = await answer;
    item.state.job.leaseTtlMs = beat.leaseTtlMs;
    item.renewedAt = sentAt;
  } catch (error) {
    if (item.settled) {
      return;
    }

    if (isLeaseLost(error)) {
      runtime.log.warn(
        { jobId: item.id, err: error },
        'lease lost: stopping the job'
      );
      stopJob(
        runtime,
        item,
        item.stopping === 'cancelled' ? 'cancelled' : 'lost'
      );
    } else {
      runtime.log.warn({ jobId: item.id, err: error }, 'heartbeat failed');
    }
  }
};

/**
 * Renews the lease of a job waiting for its previous attempt to stop. A job
 * whose lease is lost is dropped.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {ExecJob} job - The waiting job
 * @param {Renewal} renewal - Its answer
 * @returns {Promise<void>}
 */
const renewDeferred = async (runtime, job, { sentAt, answer }) => {
  try {
    const beat = await answer;
    job.leaseTtlMs = beat.leaseTtlMs;
    job.leaseSentAt = sentAt;
  } catch (error) {
    if (isLeaseLost(error)) {
      runtime.deferred.delete(job.id);
    } else {
      runtime.log.warn({ jobId: job.id, err: error }, 'heartbeat failed');
    }
  }
};

/**
 * Renews every lease this node holds, all at once: with one write where the
 * queue is in this node's own store.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @returns {Promise<void>}
 */
export const heartbeat = async runtime => {
  const { queue, ctx } = runtime;
  const items = runtime.tracked.values().filter(holdsLease).toArray();
  const deferred = runtime.deferred.values().toArray();
  const leases = [
    ...items.map(({ id, token }) => ({ id, token })),
    ...deferred.map(({ id, leaseToken }) => ({ id, token: leaseToken })),
  ];
  const sentAt = ctx.clock.now();
  const answers =
    'heartbeats' in queue && leases.length > 1
      ? queue.heartbeats(leases)
      : leases.map(({ id, token }) => queue.heartbeat(id, token));

  await Promise.all(
    answers.map((answer, index) => {
      const item = items[index];

      return item
        ? renew(runtime, item, { sentAt, answer })
        : renewDeferred(runtime, deferred[index - items.length], {
            sentAt,
            answer,
          });
    })
  );
};
