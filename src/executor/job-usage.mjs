import { join } from 'node:path';

import { readJsonFile } from '#core/fs.mjs';

import { LIVE_USAGE_FILE, LIVE_USAGE_MS } from './constants.mjs';
import { bestEffort, track } from './runtime.mjs';
import { jobStatusSchema } from './schemas.mjs';

/** @import { ExecutorRuntime, JobStatus, TrackedJob } from './types.d.ts' */

const snapshotSchema = jobStatusSchema.pick({ attempt: true, usage: true });

/**
 * Records the whole attempt, including any revisions to per-message counts.
 *
 * @param {ExecutorRuntime} runtime - The executor
 * @param {TrackedJob} item - The leased job
 * @param {JobStatus['usage']} usage - Cumulative counts by model
 */
export const saveUsage = async (runtime, item, usage) => {
  if (!usage.length) {
    return;
  }
  const { state } = item;
  await runtime.usage.record({
    jobId: item.id,
    provider: state.job.provider,
    accountId: state.accountId,
    effort: state.effort,
    role: 'swarm',
    nodeId: runtime.ctx.nodeId,
    snapshot: {
      attempt: state.attempt,
      entries: usage.map(entry => ({
        ...entry,
        model: entry.model ?? state.model,
      })),
    },
  });
};

/**
 * Ignore the previous attempt's file and unchanged readings.
 *
 * @param {ExecutorRuntime} runtime - The executor
 * @param {TrackedJob} item - The running job
 * @param {number} now - The monitor tick
 */
const readSnapshot = async (runtime, item, now) => {
  const path = join(runtime.paths.job(item.id).dir, LIVE_USAGE_FILE);
  const raw = await readJsonFile(path);
  if (!raw) {
    return;
  }
  const result = snapshotSchema.safeParse(raw);
  if (!result.success || result.data.attempt !== item.state.attempt) {
    return;
  }
  const current = JSON.stringify(result.data.usage);
  if (item.lastUsage !== current) {
    item.nextUsageAt = now + LIVE_USAGE_MS;
    await saveUsage(runtime, item, result.data.usage);
    item.lastUsage = current;
  }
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
