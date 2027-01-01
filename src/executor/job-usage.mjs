import { join } from 'node:path';

import { lstatOrNull } from '#core/fs.mjs';

import {
  LIVE_USAGE_FILE,
  LIVE_USAGE_MAX_BYTES,
  LIVE_USAGE_MS,
} from './constants.mjs';
import { readJobFile } from './job-files.mjs';
import { bestEffort, track } from './runtime.mjs';
import { jobStatusSchema } from './schemas.mjs';
import { saveState } from './state.mjs';

/** @import { ExecutorRuntime, JobStatus, TrackedJob } from './types.d.ts' */

const PENDING_USAGE = 'executor-pending-usage';
const snapshotSchema = jobStatusSchema.pick({
  attempt: true,
  usage: true,
  windows: true,
});

/**
 * Records the whole attempt, including any revisions to per-message counts.
 *
 * @param {ExecutorRuntime} runtime - The executor
 * @param {TrackedJob} item - The leased job
 * @param {JobStatus['usage']} usage - Cumulative counts by model
 * @param {boolean} [final] - Final status from the wrapper
 * @returns {Promise<boolean>} False when saved for a retry
 */
export const saveUsage = async (runtime, item, usage, final = false) => {
  if (!usage.length) {
    return true;
  }
  const { state } = item;
  const report = {
    jobId: item.id,
    provider: state.job.provider,
    accountId: state.accountId,
    effort: state.effort,
    role: /** @type {const} */ ('swarm'),
    nodeId: runtime.ctx.nodeId,
    snapshot: {
      ...(state.job.agent && { leaseToken: item.token, final }),
      attempt: state.attempt,
      entries: usage.map(entry => ({
        ...entry,
        model: entry.model ?? state.model,
      })),
    },
  };
  try {
    // A live reading may wait and go with others. The final one goes now.
    await runtime.usage.record(report, { later: !final });
  } catch (error) {
    if (!final) {
      throw error;
    }
    // A retry can reuse the job's directory. Keep only the report and its
    // lease proof, encrypted in the daemon's own store.
    await runtime.ctx.services.kv.set(PENDING_USAGE, state.attempt, report, {
      encrypt: true,
    });
    runtime.log.warn(
      { jobId: item.id, err: error },
      'final usage pending acknowledgement'
    );
    return false;
  }
  return true;
};

/**
 * Retry unacknowledged reports independently of job cleanup and new leases.
 * @param {ExecutorRuntime} runtime - The executor
 */
export const retryUsage = async runtime => {
  const { kv } = runtime.ctx.services;
  const keys = await kv.keys(PENDING_USAGE);
  for (const key of keys) {
    const report = await kv.get(PENDING_USAGE, key);
    if (!report || report.nodeId !== runtime.ctx.nodeId) {
      continue;
    }
    await bestEffort(
      runtime,
      { what: 'retry final usage', jobId: report.jobId },
      async () => {
        await runtime.usage.record(report);
        await kv.delete(PENDING_USAGE, key);
      }
    );
  }
};

/**
 * Ignore the previous attempt's file and unchanged readings. A file is read
 * once, and the next one not before the wrapper would write it.
 *
 * @param {ExecutorRuntime} runtime - The executor
 * @param {TrackedJob} item - The running job
 * @param {number} now - The monitor tick
 */
const readSnapshot = async (runtime, item, now) => {
  const path = join(runtime.paths.job(item.id).dir, LIVE_USAGE_FILE);
  const info = await lstatOrNull(path);
  const file =
    info && `${info.ino} ${info.size} ${info.mtimeMs} ${info.ctimeMs}`;
  if (!file || file === item.usageFile) {
    return;
  }
  item.nextUsageAt = now + LIVE_USAGE_MS;
  // Without the job: a reading that is missing holds nothing up, and a long
  // report is no sign of another program.
  const raw = await readJobFile(path, null, LIVE_USAGE_MAX_BYTES);
  if (!raw) {
    item.usageFile = file;
    return;
  }
  const result = snapshotSchema.safeParse(raw);
  if (!result.success || result.data.attempt !== item.state.attempt) {
    item.usageFile = file;
    return;
  }
  const current = JSON.stringify(result.data.usage);
  if (item.lastUsage !== current) {
    await saveUsage(runtime, item, result.data.usage);
    item.lastUsage = current;
  }
  if (result.data.windows?.length) {
    await runtime.ctx.services.usageWindows.record({
      provider: item.state.job.provider,
      accountId: item.state.accountId,
      windows: result.data.windows,
    });
  }
  // Not before it is saved, so that a failure is tried again.
  item.usageFile = file;
};

/**
 * Ship changed snapshots without holding up other jobs' lease checks.
 *
 * @param {ExecutorRuntime} runtime - The executor
 * @param {TrackedJob} item - The running job
 * @param {number} now - The monitor tick
 */
export const syncUsage = (runtime, item, now) => {
  if (
    !item.pid?.agentPid ||
    item.stopping ||
    item.finishing ||
    item.usageWrite ||
    now < (item.nextUsageAt ?? 0)
  ) {
    return;
  }
  const step = { what: 'record live usage', jobId: item.id };
  const write = bestEffort(runtime, step, async () => {
    try {
      await readSnapshot(runtime, item, now);
    } finally {
      delete item.usageWrite;
    }
  });
  item.usageWrite = track(runtime, write);
};

/**
 * Records the job's usage once: a restart that finishes the job again must not
 * count it twice.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {JobStatus | null} status - Its status, which carries the usage
 * @returns {Promise<void>}
 */
export const recordUsage = async (runtime, item, status) => {
  if (item.state.usageRecorded) {
    return;
  }

  await item.usageWrite;
  // What waits in a batch goes before the job's result: afterwards the
  // records of an ended job are skipped.
  await runtime.usage.flush?.();

  if (!status) {
    return;
  }

  item.state.usageRecorded = await saveUsage(runtime, item, status.usage, true);
  if (item.state.usageRecorded) {
    await saveState(runtime.paths, item);
  }
};
