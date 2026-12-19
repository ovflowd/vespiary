import { readFile } from 'node:fs/promises';
import { dirname, join, normalize } from 'node:path/posix';

import { limitsSchema } from '#config/sections/system.mjs';

/** @import { Services } from '#services/types.d.ts' */
/** @import { JobLimits } from './types.d.ts' */

/**
 * Resource controls shared by the socket service and transient user units.
 *
 * @param {JobLimits} [limits] - The installed or requested bounds
 * @returns {string[]} Service directives
 */
export const unitLimits = (limits = limitsSchema.parse({})) => [
  `MemoryMax=${limits.memoryMax}`,
  `TasksMax=${limits.tasksMax}`,
  ...(limits.cpuQuota ? [`CPUQuota=${limits.cpuQuota}`] : []),
  'OOMPolicy=continue',
];

/**
 * Converts the binary units accepted by the executor setting.
 *
 * @param {string} size - A validated memoryMax
 * @returns {number} Bytes
 */
export const memoryBytes = size =>
  Number(size.slice(0, -1)) * (size.endsWith('G') ? 2 ** 30 : 2 ** 20);

/**
 * Leaves 15% for the OS and other work, including the daemon.
 *
 * @param {{available:number,total:number}} memory - Host reading
 * @param {number} budget - Bytes per new job
 * @param {number} reserved - Full budgets of running and deferred jobs
 * @param {boolean} [idle] - No tracked or deferred leases on this node
 * @returns {number} Additional jobs that fit
 */
export const memorySlots = (memory, budget, reserved, idle = false) => {
  return Math.max(
    idle ? 1 : 0,
    Math.floor((memory.available - memory.total * 0.15 - reserved) / budget)
  );
};

/**
 * @param {string} path - Controller file
 * @returns {Promise<number|null>} Bytes, or null for unlimited or unavailable
 */
const bytes = async path => {
  const value = await readFile(path, 'utf8').catch(() => '');
  const count = /^\d+$/.test(value.trim()) ? Number(value) : null;
  // v1 represents unlimited as LONG_MAX rounded down to a page boundary.
  return count !== null && count >= 2 ** 63 - 65536 ? null : count;
};

/**
 * Prefer the v1 memory controller on hybrid hosts.
 * @param {string} root - Cgroup mount parent
 * @param {string} membership - Process cgroup membership file
 */
const memoryGroup = async (root, membership) => {
  const groups = await readFile(membership, 'utf8').catch(() => '');
  const legacy = groups.match(/^\d+:(?:[^:\n]+,)?memory(?:,[^:\n]+)?:(\/.*)$/m);
  const path = legacy?.[1] ?? groups.match(/^0::(\/.*)$/m)?.[1];
  const mount = legacy ? join(root, 'memory') : root;
  return path ? { legacy, mount, path: normalize(path) } : null;
};

/**
 * A job can release memory before the host sample, so crediting its usage
 * could count the same bytes twice. Keep larger launch limits on reload.
 * @param {number} budget - Bytes per new job
 * @param {Iterable<{limits?: {memoryMax:number|null}}>} tracked - Running leases
 * @param {number} deferred - Leases waiting to start
 */
export const jobReservation = (budget, tracked, deferred) => {
  let reserved = deferred * budget;
  for (const job of tracked) {
    reserved += Math.max(budget, job.limits?.memoryMax ?? 0);
  }
  return reserved;
};

/** @typedef {{total:number,available:number}} HostMemory */

/**
 * The tightest ceiling and least remaining space can belong to different
 * ancestors, since each parent's usage includes sibling workloads.
 * @param {HostMemory | (() => Promise<HostMemory>)} sample - Host reading or live sampler
 * @param {string} [root] - Cgroup mount parent (v1 memory mounts under memory)
 * @param {string} [membership] - Process cgroup membership file
 */
export const hostMemory = async (
  sample,
  root = '/sys/fs/cgroup',
  membership = '/proc/self/cgroup'
) => {
  const groupInfo = await memoryGroup(root, membership);
  if (!groupInfo) {
    return typeof sample === 'function' ? sample() : sample;
  }

  const { legacy, mount, path } = groupInfo;
  const files = legacy
    ? [
        'memory.limit_in_bytes',
        'memory.usage_in_bytes',
        'memory.soft_limit_in_bytes',
      ]
    : ['memory.max', 'memory.current', 'memory.high'];
  const levels = [];
  for (let group = path; ; group = dirname(group)) {
    const dir = join(mount, group);
    levels.push(Promise.all(files.map(file => bytes(join(dir, file)))));
    if (group === '/') {
      break;
    }
  }
  const [memory, readings] = await Promise.all([
    typeof sample === 'function' ? sample() : sample,
    Promise.all(levels),
  ]);
  let { total, available } = memory;
  let pending = Infinity;
  for (const [max, current, high] of readings) {
    const limit = Math.min(max ?? Infinity, high ?? Infinity);
    total = Math.min(total, limit);
    // When usage is unknown, the next readable ancestor includes this group.
    pending = Math.min(pending, limit);
    if (typeof current === 'number') {
      available = Math.min(available, Math.max(0, pending - current));
      pending = Infinity;
    }
  }
  // With no readable usage under a ceiling, count all host usage against it.
  if (Number.isFinite(pending)) {
    const used = memory.total - memory.available;
    available = Math.min(available, Math.max(0, pending - used));
  }
  return { total, available };
};

/** @type {WeakSet<Services>} */
export const waitingForMemory = new WeakSet();

/** @param {number} total - Host memory
 * @param {JobLimits} limits - Local settings
 * @param {number} [budget] - Reservation including installed isolated limits
 */
export const budgetWarning = (
  total,
  limits,
  budget = memoryBytes(limits.memoryMax)
) => {
  if (total <= 0 || budget <= total * 0.85) {
    return null;
  }
  const label =
    budget === memoryBytes(limits.memoryMax)
      ? `Job memory budget ${limits.memoryMax}`
      : 'Isolated job memory reservation';
  return `${label} exceeds usable host memory. Only one job can run at a time.`;
};
