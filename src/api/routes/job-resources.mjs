import { nodeHealth } from '#cluster/health.mjs';
import { launchLimits } from '#executor/controls.mjs';
import { waitingForMemory } from '#executor/limits.mjs';
import { liveCapacity } from '#executor/pool/index.mjs';

/** @import { RouteContext } from '../types.d.ts' */
/** @import { z } from 'zod' */
/** @import { Job, Sample } from '#services/types.d.ts' */

/**
 * @typedef {{
 * memoryBytes: number | null,
 * tasks: unknown,
 * memoryMax: unknown,
 * tasksMax: unknown,
 * cpu:z.output<typeof launchLimits>['cpu']|null,
 * cpuQuota: string | null,
 * limitState: z.output<typeof launchLimits>['state'] | 'unknown',
 * detached: boolean
 * }} ResourceUsage
 */

/**
 * @typedef {{
 * memoryPeak: number | null,
 * memoryEstimate: unknown,
 * pausedForMemory: boolean,
 * heldByMemoryLimit: boolean
 * }} MemoryUsage
 */

/**
 * Memory is the blocker only when every matching online node is waiting.
 *
 * @param {RouteContext} ctx - The route context
 * @param {Job} job - The visible job
 * @returns {Promise<boolean>} Whether the job is waiting for memory
 */
const memoryWait = async (ctx, job) => {
  const now = ctx.clock.now();
  if (job.state !== 'queued' || (job.availableAt ?? 0) > now) {
    return false;
  }
  const nodes = await ctx.services.nodes.list();
  const eligible = nodes.filter(
    node =>
      !node.draining &&
      node.capabilities.includes('agents') &&
      nodeHealth(node, now) === 'online' &&
      (!job.nodeAffinity || job.nodeAffinity === node.id) &&
      job.labels.every(label => node.labels.includes(label))
  );
  return (
    eligible.length > 0 &&
    eligible.every(node =>
      node.id === ctx.nodeId
        ? waitingForMemory.has(ctx.services)
        : node.stats.waitingForMemory === true
    )
  );
};

/**
 * Preserve an explicit null (unlimited) even when a finite ceiling was requested.
 * @param {Record<string,unknown>|undefined} data - Normalized counters
 * @param {z.output<typeof launchLimits>|undefined} limits - Launch snapshot
 * @returns {{ memoryMax: unknown, tasksMax: unknown }}
 * An observed ceiling takes precedence over the requested ceiling.
 */
const sampledCeilings = (data = {}, limits) => ({
  memoryMax: Object.hasOwn(data, 'memoryMax')
    ? data.memoryMax
    : (limits?.memoryMax ?? null),
  tasksMax: Object.hasOwn(data, 'tasksMax')
    ? data.tasksMax
    : (limits?.tasksMax ?? null),
});

/**
 * @param {Sample|null} last - Executing node sample
 * @param {z.output<typeof launchLimits>|undefined} limits - Launch snapshot
 * @returns {ResourceUsage}
 * Counters and ceilings, with the provenance of the configured limits.
 */
const usageFields = (last, limits) => ({
  memoryBytes: last?.rssBytes ?? null,
  tasks: last?.data.tasks ?? null,
  ...sampledCeilings(last?.data, limits),
  cpu: limits?.cpu ?? null,
  cpuQuota: limits?.cpuQuota ?? null,
  limitState: limits?.state ?? 'unknown',
  detached: limits?.detached ?? last?.data.source === 'proc',
});

/**
 * Prefer live cgroup memory, falling back to the executing node's sample.
 * @param {RouteContext} ctx - Services
 * @param {Job} job - Requested job
 * @param {Sample|null} last - Executing node sample
 * @param {ReturnType<typeof usageFields>} fields - Resource limits and sample
 * @returns {ResourceUsage & MemoryUsage}
 * The best available counters, peak and scheduler estimate for the job.
 */
const resourceMemory = (ctx, job, last, fields) => {
  const live = liveCapacity
    .get(ctx.services)
    ?.jobs.find(item => item.id === job.id);
  const sample = last?.data ?? {};
  const peaks = [live?.peak, job.memoryPeak, sample.memoryPeak]
    .map(Number)
    .filter(Number.isFinite);
  return {
    ...fields,
    memoryBytes: live?.current ?? fields.memoryBytes,
    memoryPeak: Math.max(0, ...peaks) || null,
    memoryEstimate: live?.estimate ?? sample.memoryEstimate ?? null,
    pausedForMemory: live?.paused ?? sample.pausedForMemory === true,
    heldByMemoryLimit: live?.held ?? sample.heldByMemoryLimit === true,
  };
};

/**
 * @param {RouteContext} ctx - Services
 * @param {Job} job - Requested job
 * @returns {Promise<ResourceUsage & MemoryUsage & { waitingForMemory: boolean }>}
 * Only running jobs can be paused or held by a memory limit.
 */
export const jobResources = async (ctx, job) => {
  const { id } = job;
  const [start, lease, reading] = await Promise.all(
    ['job.started', 'job.leased', 'job.limits'].map(type =>
      ctx.services.eventsLog.latest(type, { subjectId: id })
    )
  );
  const current =
    start &&
    start.id > (lease?.id ?? 0) &&
    !['queued', 'leased'].includes(job.state)
      ? start
      : null;
  const latest =
    current && reading && reading.id > current.id ? reading : current;
  const limits = launchLimits.safeParse(latest?.data.limits).data;
  let last = null;
  if (current) {
    const [sample] = await ctx.services.samples.list({
      subjectKind: 'job',
      subjectId: id,
      limit: 1,
      since: current.at,
    });
    if (sample && sample.nodeId === current.data.nodeId) {
      last = sample;
    }
  }
  const waiting = await memoryWait(ctx, job);
  const memory = resourceMemory(ctx, job, last, usageFields(last, limits));
  // The last sample of a finished job predates its end.
  const running = job.state === 'running';
  return {
    ...memory,
    pausedForMemory: running && memory.pausedForMemory,
    heldByMemoryLimit: running && memory.heldByMemoryLimit,
    waitingForMemory: waiting,
  };
};
