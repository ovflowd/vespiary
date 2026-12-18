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
 * @param {number} reserved - Outstanding commitments to running jobs
 * @param {boolean} [idle] - No tracked or deferred leases on this node
 * @returns {number} Additional jobs that fit
 */
export const memorySlots = (memory, budget, reserved, idle = false) => {
  const effective = Math.min(budget, Math.max(1, memory.total * 0.85));
  if (effective < budget) {
    return idle ? 1 : 0;
  }
  return Math.max(
    idle ? 1 : 0,
    Math.floor((memory.available - memory.total * 0.15 - reserved) / effective)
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
 * The tightest ceiling and least remaining space can belong to different
 * ancestors, since each parent's usage includes sibling workloads.
 * @param {{total:number,available:number}} memory - Physical host reading
 * @param {string} [root] - Cgroup mount parent (v1 memory mounts under memory)
 * @param {string} [membership] - Process cgroup membership file
 */
export const hostMemory = async (
  memory,
  root = '/sys/fs/cgroup',
  membership = '/proc/self/cgroup'
) => {
  const groups = await readFile(membership, 'utf8').catch(() => '');
  const legacy = groups.match(/^\d+:(?:[^:\n]+,)?memory(?:,[^:\n]+)?:(\/.*)$/m);
  const path = legacy?.[1] ?? groups.match(/^0::(\/.*)$/m)?.[1];
  if (!path) {
    return memory;
  }

  let { total, available } = memory;
  const mount = legacy ? join(root, 'memory') : root;
  const files = legacy
    ? [
        'memory.limit_in_bytes',
        'memory.usage_in_bytes',
        'memory.soft_limit_in_bytes',
      ]
    : ['memory.max', 'memory.current', 'memory.high'];
  let pending = Infinity;
  for (let group = normalize(path); ; group = dirname(group)) {
    const dir = join(mount, group);
    const [max, current, high] = await Promise.all(
      files.map(file => bytes(join(dir, file)))
    );
    const limit = Math.min(max ?? Infinity, high ?? Infinity);
    total = Math.min(total, limit);
    // When usage is unknown, the next readable ancestor includes this group.
    pending = Math.min(pending, limit);
    if (typeof current === 'number') {
      available = Math.min(available, Math.max(0, pending - current));
      pending = Infinity;
    }
    if (group === '/') {
      // No ancestor reported usage under a ceiling: count everything the
      // host uses against it rather than assume the group is empty.
      if (Number.isFinite(pending)) {
        const used = memory.total - memory.available;
        available = Math.min(available, Math.max(0, pending - used));
      }
      return { total, available };
    }
  }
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
