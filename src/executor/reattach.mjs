import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { settingsInForce } from '#cluster/primary-rules.mjs';
import { isTokenRefusal } from '#core/errors.mjs';
import { isProcessAlive, nodeStartedAt } from '#core/proc.mjs';
import { GATE_CONFIG_FILE } from '#security/constants.mjs';
import { commandsOf, hookProblem } from '#security/deployed-hooks.mjs';
import { gateHookArgv } from '#security/gate.mjs';

import { openToolGate } from './catalog.mjs';
import { cleanup, failPreparation, removeReview } from './cleanup.mjs';
import { finish } from './finish.mjs';
import { recordWrapper } from './job-end.mjs';
import {
  newTrackedJob,
  readPid,
  readPidFile,
  readStatus,
} from './job-files.mjs';
import { releaseMemoryPause } from './pool/pressure.mjs';
import { watchResources } from './resource-events.mjs';
import { bestEffort, track } from './runtime.mjs';
import { freshState, loadState, stateDir } from './state.mjs';
import { stopJob } from './stop.mjs';

/**
 * @import {
 *   ExecJob,
 *   ExecutorRuntime,
 *   JobState,
 *   JobStatus,
 *   PidInfo,
 *   TrackedJob,
 * } from './types.d.ts'
 */

/**
 * The pids of a job launched by an earlier run of the daemon. An older daemon
 * did not record the control group of an isolated one. Its pid file names the
 * wrapper, whose group the kernel then has. A process outside the launcher's
 * units is no wrapper, whatever the file says. A job of this version without a
 * group never got the word to start, so nothing of it runs.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @returns {Promise<PidInfo | null>} The pids, or null when unknown
 */
const knownPid = async (runtime, item) => {
  const { launcher, statusKey, wrapper } = item.state;
  if (launcher === 'isolated' && !statusKey && !wrapper) {
    const named = await readPidFile(runtime.paths, item);
    if (named) {
      await recordWrapper(runtime, item, named);
    }
  }
  const pid = await readPid(runtime.paths, item);

  return pid;
};

/**
 * Stops what is left of an attempt this node no longer holds a lease for, and
 * cleans up after it.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {JobState} state - The attempt's saved state
 * @returns {Promise<void>}
 */
const stopStale = async (runtime, state) => {
  const item = newTrackedJob(runtime.ctx.clock, state.job, state);
  runtime.tracked.set(item.id, item);

  if (state.phase !== 'launched') {
    await cleanup(runtime, item);

    return;
  }

  item.pid = await knownPid(runtime, item);
  stopJob(runtime, item, 'lost');
};

/**
 * Renews the lease of a job found running after a restart, and records it as
 * running if the queue did not yet.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @returns {Promise<void>}
 */
const resume = async (runtime, item) => {
  const { job, workspace } = item.state;
  const sentAt = runtime.ctx.clock.now();
  try {
    const beat = await runtime.queue.heartbeat(item.id, item.token);
    item.state.job.leaseTtlMs = beat.leaseTtlMs;
    item.renewedAt = sentAt;

    if (job.state === 'leased') {
      await runtime.queue.markRunning(item.id, item.token, {
        usedAccountId: item.state.accountId,
        usedAccountLabel: item.state.accountLabel,
        ...(job.agent && { attempt: item.state.attempt }),
        pid: item.pid?.pid ?? null,
        branch: workspace?.branch ?? null,
      });
    }

    runtime.log.info(
      { jobId: item.id, pid: item.pid?.pid },
      'reattached to running job'
    );
  } catch (error) {
    runtime.log.warn(
      { jobId: item.id, err: error },
      'lease lost while the daemon was down: stopping the orphan'
    );
    stopJob(runtime, item, 'lost');
  }
};

/**
 * @param {ExecutorRuntime} runtime - The executor
 * @param {TrackedJob} item - Live attempt
 * @returns {Promise<boolean>} Whether a retry replaces this attempt
 */
const stopIfStale = async (runtime, item) => {
  const { state } = item;
  const { job } = state;
  if (job.provider !== 'claude' || item.stopping) {
    return false;
  }
  const saved = state.hookCommands;
  const expected = commandsOf({
    gateCommand: saved?.gate
      ? gateHookArgv({
          scope: 'job',
          configFile: join(runtime.paths.home, GATE_CONFIG_FILE),
        })
      : null,
  });
  const { messaging } = await settingsInForce(runtime.ctx);
  const problem = await hookProblem(
    join(runtime.paths.job(job.id).dir, 'claude-settings.json'),
    {
      home: runtime.paths.home,
      scope: 'job',
      expected,
      user: runtime.isolation?.user,
      approvalTimeoutSec: messaging.approvals.timeoutSec,
    }
  );
  if (!saved || saved.gate !== expected.gate || problem) {
    runtime.log.warn(
      { jobId: job.id, problem },
      'retrying job with refreshed Claude hooks'
    );
    // Transfer the lease to the replacement. The monitor renews deferred
    // leases and release() launches only after the old wrapper has exited.
    if (!item.stopping) {
      // Refreshing hooks must not authorize a new repository, even for an
      // older workspace that never recorded a fingerprint.
      runtime.deferred.set(job.id, {
        ...job,
        leaseSentAt: item.renewedAt,
        restart: { repositoryIdentity: state.workspace?.repositoryIdentity },
      });
      stopJob(runtime, item, 'lost');
    }
    return true;
  }
  return false;
};

/**
 * Whether the restart of this node ended a job whose process is gone: the node
 * started after it and it left no result, or the system stopped it before one
 * of its own limits did.
 *
 * @param {TrackedJob} item - The job, whose status was read
 * @param {JobStatus | null} status - Its status, if it left one
 * @param {number} startedAt - When this node started
 * @returns {boolean} False when the work may be at fault
 */
const endedByRestart = ({ state, statusProblem }, status, startedAt) => {
  const { launchedAt, timeoutAt, memoryPausedAt } = state;
  if (!status) {
    return !statusProblem && launchedAt !== null && launchedAt < startedAt;
  }

  return (
    status.reason === 'cancelled' &&
    memoryPausedAt === undefined &&
    (timeoutAt === null || status.finishedAt < timeoutAt)
  );
};

/**
 * A job this node held when the daemon stopped. Alive ones are monitored again,
 * finished ones are settled, and ones that died without a status are failed
 * (retryable). State left by an earlier lease of the job is stopped first.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {ExecJob} job - The job as the queue has it leased to this node
 * @param {number} startedAt - When this node started
 * @returns {Promise<void>}
 */
const adopt = async (runtime, job, startedAt) => {
  const state = await loadState(runtime.paths, job.id);
  if (state && state.job.leaseToken !== job.leaseToken) {
    runtime.log.warn(
      { jobId: job.id },
      'the job was leased again while the daemon was down: stopping the old attempt'
    );
    runtime.deferred.set(job.id, job);
    await stopStale(runtime, state);

    return;
  }

  if (state) {
    state.job = { ...state.job, ...job };
  }

  const item = newTrackedJob(runtime.ctx.clock, job, state ?? freshState(job));
  runtime.tracked.set(job.id, item);

  if (state?.phase !== 'launched') {
    await failPreparation(
      runtime,
      item,
      new Error('the daemon stopped while the job was being prepared'),
      'connection'
    );

    return;
  }

  item.pid = await knownPid(runtime, item);
  const status = await readStatus(runtime.paths, item);
  let alive = false;
  if (item.pid) {
    alive = await isProcessAlive(item.pid.pid, item.pid.startTime);
  }

  // Stopped as hung before the restart: it ends as that, not as a crash.
  const stalled = state.stalledMin !== undefined;
  if (status || !alive) {
    if (stalled) {
      item.stopping = 'stalled';
    }
    item.endedByRestart = endedByRestart(item, status, startedAt);
    void track(runtime, finish(runtime, item));

    return;
  }

  await releaseMemoryPause(runtime, item);
  await resume(runtime, item);
  if (stalled) {
    stopJob(runtime, item, 'stalled');
  }
  const stale = await stopIfStale(runtime, item);
  if (stale) {
    return;
  }
  if (!item.stopping) {
    await bestEffort(
      runtime,
      { what: 'answer its MCP calls again', jobId: job.id },
      () => openToolGate(runtime, item)
    );
  }
  await watchResources(item);
};

/**
 * Stops attempts whose lease went elsewhere while the daemon was down (another
 * node reclaimed them, or they were cancelled): their agents must not keep
 * running.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {Set<string>} held - The jobs this node still holds
 * @returns {Promise<void>}
 */
const stopOrphans = async (runtime, held) => {
  const names = await readdir(stateDir(runtime.paths)).catch(() => []);
  for (const name of names) {
    const match = /^(.+)\.([^.]+)\.review$/.exec(name);
    if (match) {
      const [, jobId, attempt] = match;
      await bestEffort(runtime, { what: 'retry review cleanup', jobId }, () =>
        removeReview(runtime, jobId, attempt)
      );
    }
  }
  const jobIds = names
    .filter(name => name.endsWith('.json'))
    .map(name => name.slice(0, -'.json'.length))
    .filter(jobId => !held.has(jobId) && !runtime.tracked.has(jobId));
  for (const jobId of jobIds) {
    const state = await loadState(runtime.paths, jobId);
    if (!state) {
      continue;
    }

    runtime.log.warn(
      { jobId },
      'this node no longer holds the job: stopping what is left of it'
    );
    await bestEffort(runtime, { what: 'stop the orphaned job', jobId }, () =>
      stopStale(runtime, state)
    );
  }
};

/**
 * After a restart: picks up the jobs this node held, and stops what is left of
 * the ones it no longer holds. That is all of them once the primary refuses
 * the node token, as it does after the node was removed: no lease can be
 * renewed or settled with it.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @returns {Promise<void>}
 */
export const reattach = async runtime => {
  /** @type {ExecJob[]} */
  let jobs;
  try {
    jobs = await runtime.queue.leasedBy(runtime.ctx.nodeId);
  } catch (error) {
    if (isTokenRefusal(error)) {
      await stopOrphans(runtime, new Set());
    }

    throw error;
  }

  const fresh = jobs.filter(
    job => !runtime.tracked.has(job.id) && !runtime.deferred.has(job.id)
  );
  const startedAt = await nodeStartedAt(runtime.ctx.clock.now());
  for (const job of fresh) {
    await bestEffort(
      runtime,
      { what: 'reattach to the job', jobId: job.id },
      () => adopt(runtime, job, startedAt)
    );
  }

  await stopOrphans(runtime, new Set(jobs.map(job => job.id)));
};
