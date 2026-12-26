import { HOUR_MS, MINUTE_MS } from '#core/constants.mjs';
import { hasErrorCode } from '#core/errors.mjs';
import { lstatOrNull } from '#core/fs.mjs';

import { bestEffort, track } from './runtime.mjs';
import { saveState } from './state.mjs';
import { stopJob } from './stop.mjs';

/**
 * @import {
 *   ExecJob,
 *   ExecutorRuntime,
 *   JobActivity,
 *   ProcStat,
 *   QuietJob,
 *   TrackedJob,
 * } from './types.d.ts'
 */

/** How often a running job is looked at. */
export const STALL_SAMPLE_MS = 30_000;

/**
 * The share of one processor below which a job computes nothing: a wrapper
 * and a CLI that only wait stay far below it, a build or a test run far above.
 */
export const STALL_CPU_SHARE = 0.01;

/**
 * Bytes a second the job's processes read and write below which nothing
 * arrives: a model that answers in a stream sends more, the wake-ups of a
 * waiting program less.
 */
export const STALL_IO_RATE = 256;

/**
 * How long a leased job may take until its agent starts. Cloning, fetching and
 * adding the worktree have 90 minutes between them before Git gives up.
 */
export const START_LIMIT_MS = 2 * HOUR_MS;

/** When a job that has not started was first seen waiting. */
const waitingSince = new WeakMap();

/**
 * Whether a figure moved by a rate or more. A sum over processes also drops
 * when one of them exits, which is something happening as well.
 *
 * @param {number | null} before - The figure at the last look
 * @param {number | null} after - The figure now
 * @param {number} least - The least change that counts
 * @returns {boolean} True when it did
 */
const moved = (before, after, least) =>
  before !== null && after !== null && Math.abs(after - before) >= least;

/**
 * How long a job has been quiet after another look at it. Output, processor
 * time or bytes moved start the count again, and so does processor time
 * nobody can read: a job is never taken for hung on what is not known. A look
 * that comes late, after the machine slept or its clock was set, counts as two
 * looks at most, for the quiet time and for what a job must have done in it.
 *
 * @param {QuietJob | undefined} before - The look before, if any
 * @param {JobActivity & { now: number, output: string }} sample - This look
 * @returns {QuietJob} This look, with the time the job has been quiet
 */
export const nextQuiet = (before, sample) => {
  const elapsedMs = before
    ? Math.min(sample.now - before.at, 2 * STALL_SAMPLE_MS)
    : 0;
  const active =
    !before ||
    elapsedMs <= 0 ||
    before.output !== sample.output ||
    before.cpuUsec === null ||
    sample.cpuUsec === null ||
    moved(before.cpuUsec, sample.cpuUsec, elapsedMs * 1000 * STALL_CPU_SHARE) ||
    moved(before.ioBytes, sample.ioBytes, (elapsedMs / 1000) * STALL_IO_RATE);

  return {
    at: sample.now,
    cpuUsec: sample.cpuUsec,
    ioBytes: sample.ioBytes,
    output: sample.output,
    quietMs: active ? 0 : (before?.quietMs ?? 0) + elapsedMs,
  };
};

/**
 * How long a job may be quiet: its project's own limit, else the swarm's.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {ExecJob} job - The job
 * @returns {Promise<number>} Milliseconds, or 0 when quiet jobs are left alone
 */
export const stallLimitMs = async (runtime, job) => {
  const { stall } = job.project?.providerOverrides ?? {};
  const own = /** @type {{ timeoutMin?: unknown } | null | undefined} */ (stall)
    ?.timeoutMin;
  if (typeof own === 'number' && Number.isInteger(own) && own >= 0) {
    return own * MINUTE_MS;
  }
  const swarm = await runtime.ctx.services.settings.get('swarm');

  return swarm.stallTimeoutMin * MINUTE_MS;
};

/**
 * The size and time of the logs the agent writes, which change with every
 * line.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @returns {Promise<string>} Both, for both logs
 */
const outputMark = async (runtime, item) => {
  const files = runtime.paths.job(item.id);
  const logs = await Promise.all(
    [files.output, files.stderr].map(path => lstatOrNull(path))
  );

  return logs.map(info => `${info?.size}:${info?.mtimeMs}`).join(' ');
};

/**
 * What a quiet job waits for that only the queue knows. A queue that does not
 * answer, or cannot, counts as a wait: the job goes on.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @returns {Promise<string | null>} The wait, or null when there is none
 */
const openWait = async (runtime, item) => {
  try {
    const open = await runtime.queue.waits(item.id, item.token);
    if (!open) {
      return 'what its primary cannot tell';
    }
    if (open.subJobs) {
      return 'its sub-jobs';
    }

    return open.approvals ? 'an approval' : null;
  } catch (error) {
    if (!hasErrorCode(error, 'E_CONFLICT')) {
      runtime.log.warn({ jobId: item.id, err: error }, 'could not ask waits');
    }

    return 'an answer of the queue';
  }
};

/**
 * Whether the agent of a launched job runs and nothing else already ends or
 * holds the job.
 *
 * @param {TrackedJob} item - The job
 * @returns {boolean} True while it can be taken for hung
 */
const watched = item =>
  item.state.phase === 'launched' &&
  item.state.timeoutAt !== null &&
  item.state.memoryPausedAt === undefined &&
  !item.stopping &&
  !item.finishing &&
  !item.waitsForGit &&
  !item.settled;

/**
 * Looks at a running job twice a minute, and stops it once it has neither
 * written output, used the processor nor moved bytes for as long as a job may,
 * unless it waits for sub-jobs or an approval, or did when it was last asked
 * about. Its failure counts as an attempt, so the queue runs it again or parks
 * it.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {{ now: number, processes: () => Promise<ProcStat[]> }} pass - The
 * clock's time and the host's processes
 * @returns {Promise<void>}
 */
export const watchStall = async (runtime, item, { now, processes }) => {
  if (!watched(item)) {
    delete item.quiet;

    return;
  }
  const last = item.quiet;
  if (last && now >= last.at && now - last.at < STALL_SAMPLE_MS) {
    return;
  }

  const limitMs = await stallLimitMs(runtime, item.state.job);
  if (!limitMs) {
    delete item.quiet;

    return;
  }

  const activity = await runtime.sampleJobActivity(item, processes);
  const output = await outputMark(runtime, item);
  item.quiet = nextQuiet(last, { ...activity, now, output });
  if (last && item.quiet.quietMs === 0) {
    item.waited = false;
  }
  if (item.quiet.quietMs < limitMs || !watched(item)) {
    return;
  }

  const looked = item.quiet;
  const wait = await openWait(runtime, item);
  // The answer can take as long as a request to the primary may.
  if (item.quiet !== looked || !watched(item)) {
    return;
  }
  if (wait || item.waited) {
    // What it waited for can have ended a moment ago: the time starts again.
    runtime.log.info({ jobId: item.id, wait }, 'quiet job waits: left alone');
    looked.quietMs = 0;
    item.waited = Boolean(wait);

    return;
  }

  item.state.stalledMin = Math.round(limitMs / MINUTE_MS);
  runtime.log.warn(
    { jobId: item.id, quietMin: item.state.stalledMin },
    'no output, processor use or traffic: stopping the job to try it again'
  );
  stopJob(runtime, item, 'stalled');
  // A daemon that restarts while the job stops still says why it ended.
  await bestEffort(
    runtime,
    { what: 'keep why the job stops', jobId: item.id },
    () => saveState(runtime.paths, item)
  );
};

/** What a look at has not ended for: a job, or the executor's leases. */
const looking = new WeakSet();

/**
 * Looks without holding up the pass over the jobs, one look at a time. That
 * pass keeps the fence of every lease, and a question to the primary may wait
 * for its answer as long as a lease has left.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {{ key: object, jobId: string }} what - What is looked at
 * @param {() => Promise<void>} look - The look
 */
const aside = (runtime, { key, jobId }, look) => {
  if (looking.has(key)) {
    return;
  }
  looking.add(key);
  /** Looks, and says why it could not. */
  const run = async () => {
    try {
      await look();
    } catch (error) {
      const entry = { jobId, err: error };
      runtime.log.warn(entry, 'could not look for a job that hangs');
    } finally {
      looking.delete(key);
    }
  };
  void track(runtime, run());
};

/**
 * Gives a lease back that led to no agent in time, as a failed attempt.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {ExecJob} job - The job
 * @param {string} why - What kept it from starting
 * @returns {Promise<void>}
 */
const failStart = async (runtime, job, why) => {
  const minutes = Math.round(START_LIMIT_MS / MINUTE_MS);
  const { nodeName } = runtime.ctx.config.cluster;
  runtime.log.warn({ jobId: job.id, why }, 'job never started: failing it');
  await runtime.queue.fail(job.id, job.leaseToken, {
    error: `did not start within ${minutes} min on ${nodeName}: ${why}`,
    kind: 'start',
    retryable: true,
  });
};

/**
 * Whether a job that has not started waited longer than one may. Quiet jobs
 * that are left alone are left alone here too.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {object} key - What stands for this wait
 * @param {ExecJob} job - The job
 * @param {number} now - The clock's time
 * @returns {Promise<boolean>} True once it did
 */
const overdue = async (runtime, key, job, now) => {
  const since = waitingSince.get(key) ?? now;
  waitingSince.set(key, since);
  if (now - since <= START_LIMIT_MS) {
    return false;
  }
  const limitMs = await stallLimitMs(runtime, job);

  return limitMs > 0;
};

/**
 * Ends the lease of every job here that stays leased without starting: one
 * whose preparation does not finish, and one that waits for its attempt before
 * to stop. The queue tries it again, here or on another node. What still runs
 * of the preparation cleans up after itself when it ends.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {number} now - The clock's time
 * @returns {Promise<void>}
 */
export const watchStarts = async (runtime, now) => {
  for (const item of runtime.tracked.values()) {
    if (item.state.phase !== 'preparing' || item.stopping || item.settled) {
      continue;
    }
    const late = await overdue(runtime, item, item.state.job, now);
    if (late) {
      stopJob(runtime, item, 'lost');
      await failStart(runtime, item.state.job, 'its preparation did not end');
    }
  }
  for (const job of runtime.deferred.values()) {
    const late = await overdue(runtime, job, job, now);
    if (late) {
      runtime.deferred.delete(job.id);
      await failStart(runtime, job, 'its attempt before did not stop');
    }
  }
};

/**
 * `watchStall` for the pass over the jobs, which does not wait for it.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {{ now: number, processes: () => Promise<ProcStat[]> }} pass - The
 * clock's time and the host's processes
 * @returns {void}
 */
export const lookForStall = (runtime, item, pass) =>
  aside(runtime, { key: item, jobId: item.id }, () =>
    watchStall(runtime, item, pass)
  );

/**
 * `watchStarts` for the pass over the jobs, which does not wait for it.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {number} now - The clock's time
 * @returns {void}
 */
export const lookForStarts = (runtime, now) =>
  aside(runtime, { key: runtime, jobId: '' }, () => watchStarts(runtime, now));
