/**
 * Whether the disk of this node has room: a node stops leasing before it is
 * full, and a job that ends on a full disk is not taken for one that crashed.
 */
import { statfs } from 'node:fs/promises';

import { cleanUpNow } from '#janitor/registry.mjs';

/** @import { ExecutorRuntime, TrackedJob } from './types.d.ts' */

const GIB = 2 ** 30;

/** Free space below which the disk has a part in how a job ended. */
const JOB_FULL_BYTES = GIB;

/** A node that stopped wants this much more before it starts again. */
const RESUME_FACTOR = 1.25;

/** Where the store remembers that the owner was told. */
const KV_NAMESPACE = 'executor.disk_full';

/**
 * What each node in this process found last, for its heartbeats: why it leases
 * nothing, or an empty text with room. @type {Map<string, string>}
 */
const problems = new Map();

/**
 * @param {string} nodeId - The node
 * @returns {string | undefined} The problem, an empty text with room, or
 * undefined while nobody has looked yet
 */
export const diskProblemOf = nodeId => problems.get(nodeId);

/**
 * @param {string} path - Any folder of a file system
 * @returns {Promise<{ freeBytes: number, totalBytes: number }>} Its room,
 * without a limit if nobody knows
 */
export const diskSpace = async path => {
  const info = await statfs(path).catch(() => null);

  return {
    freeBytes: info ? info.bavail * info.bsize : Infinity,
    totalBytes: info ? info.blocks * info.bsize : Infinity,
  };
};

/**
 * The free space a node keeps: `janitor.minFreeGb`, but never more than what is
 * left at the critical level, so that a small disk is not held early and a
 * large one not at a share that is still much.
 *
 * @param {number} totalBytes - The size of the disk
 * @param {{ minFreeGb: number, diskCriticalPct: number }} settings - The
 * janitor's settings
 * @returns {number} Bytes, 0 where nobody knows the size
 */
export const leaseFloor = (totalBytes, { minFreeGb, diskCriticalPct }) =>
  Math.min(minFreeGb * GIB, (totalBytes * (100 - diskCriticalPct)) / 100) || 0;

/**
 * Raises one alert when the node stops and one when it goes on again, restarts
 * included.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {string} problem - Why it leases nothing, or an empty text
 * @returns {Promise<void>}
 */
const tell = async ({ ctx }, problem) => {
  const { kv, eventsLog } = ctx.services;
  const told = await kv.get(KV_NAMESPACE, ctx.nodeId);
  if (Boolean(told) === Boolean(problem)) {
    return;
  }

  const node = ctx.config.cluster.nodeName;
  await eventsLog.append('alert', {
    subject: { kind: 'node', id: ctx.nodeId },
    data: {
      level: problem ? 'error' : 'info',
      kind: problem ? 'executor.disk_full' : 'executor.disk_full_works',
      subjectTitle: node,
      text: problem
        ? `No jobs start on ${node}. ${problem}`
        : `Jobs find room again on ${node}`,
    },
  });
  if (problem) {
    await kv.set(KV_NAMESPACE, ctx.nodeId, true);
  } else {
    await kv.delete(KV_NAMESPACE, ctx.nodeId);
  }
};

/** Whether the owner knows what each executor found last.
 * @type {WeakMap<ExecutorRuntime, boolean>} */
const announced = new WeakMap();

/**
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {string} problem - Why it leases nothing, or an empty text
 * @returns {Promise<void>}
 */
const announce = async (runtime, problem) => {
  if (announced.get(runtime) === Boolean(problem)) {
    return;
  }

  try {
    await tell(runtime, problem);
    announced.set(runtime, Boolean(problem));
  } catch (error) {
    // A full disk can refuse the store. The next look says it.
    runtime.log.warn({ err: error }, 'could not raise an alert');
  }
};

/**
 * Looks at the disk before a lease. A node that runs short asks its janitor to
 * clean up at once.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @returns {Promise<boolean>} Whether it must lease nothing
 */
export const lacksRoom = async runtime => {
  const { ctx, paths } = runtime;
  const settings = await ctx.services.settings.get('janitor');
  const { freeBytes, totalBytes } = await runtime.diskSpace(paths.home);
  const before = problems.get(ctx.nodeId);
  const floor = leaseFloor(totalBytes, settings);
  const full = freeBytes < floor * (before ? RESUME_FACTOR : 1);
  const problem = full
    ? before ||
      `Its disk is almost full: ${(freeBytes / GIB).toFixed(1)} GiB free where it keeps its data. Free space there; it takes jobs again by itself.`
    : '';
  problems.set(ctx.nodeId, problem);
  await announce(runtime, problem);
  if (full && !before) {
    void cleanUpNow(ctx);
  }

  return full;
};

/** Jobs that ended with next to no room on a disk they write to.
 * @type {WeakSet<TrackedJob>} */
const ranOut = new WeakSet();

/**
 * Looks when a job ends or fails to start: room can free up before it is
 * settled, so what was found once stays.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @returns {Promise<boolean>} Whether it ran out of room
 */
export const noteRoom = async (runtime, item) => {
  const { root } = item.state.workspace ?? {};
  const folders = [runtime.paths.home, ...(root ? [root] : [])];
  const spaces = await Promise.all(folders.map(runtime.diskSpace));
  if (spaces.some(({ freeBytes }) => freeBytes < JOB_FULL_BYTES)) {
    ranOut.add(item);
  }

  return ranOut.has(item);
};

/**
 * @param {TrackedJob} item - A job that ended
 * @returns {boolean} Whether {@link noteRoom} found it out of room
 */
export const ranOutOfRoom = item => ranOut.has(item);
