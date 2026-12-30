import { readFile } from 'node:fs/promises';
import { dirname, join, normalize } from 'node:path/posix';

import { jobCpuSchema, requestedCores } from '#config/sections/capacity.mjs';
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
  ...(limits.memoryMax ? [`MemoryMax=${limits.memoryMax}`] : []),
  `TasksMax=${limits.tasksMax}`,
  ...(limits.cpuQuota ? [`CPUQuota=${limits.cpuQuota}`] : []),
  ...(limits.cpuAffinity ? [`AllowedCPUs=${limits.cpuAffinity}`] : []),
  'OOMPolicy=continue',
];

/**
 * Converts the binary units accepted by the executor setting.
 *
 * @param {string} size - A validated memoryMax
 * @returns {number} Bytes
 */
export const memoryBytes = size => {
  if (!/[MG]$/.test(size)) {
    return Number(size);
  }
  const unit = size.endsWith('G') ? 2 ** 30 : 2 ** 20;
  return Number(size.slice(0, -1)) * unit;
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
 * @returns {Promise<{ legacy: RegExpMatchArray | null; mount: string; path: string; } | null>}
 * The resolved memory controller and normalized cgroup path, or null.
 */
const memoryGroup = async (root, membership) => {
  const groups = await readFile(membership, 'utf8').catch(() => '');
  const legacy = groups.match(/^\d+:(?:[^:\n]+,)?memory(?:,[^:\n]+)?:(\/.*)$/m);
  const path = legacy?.[1] ?? groups.match(/^0::(\/.*)$/m)?.[1];
  const mount = legacy ? join(root, 'memory') : root;
  return path ? { legacy, mount, path: normalize(path) } : null;
};

/** @typedef {{total:number,available:number}} HostMemory */

/**
 * The tightest ceiling and least remaining space can belong to different
 * ancestors, since each parent's usage includes sibling workloads.
 * @param {HostMemory | (() => Promise<HostMemory>)} sample - Host reading or live sampler
 * @param {string} [root] - Cgroup mount parent (v1 memory mounts under memory)
 * @param {string} [membership] - Process cgroup membership file
 * @returns {Promise<HostMemory>}
 * Total and available memory in bytes, each bounded by its own constraint.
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

/** Account for tracked and deferred jobs even before they use CPU. A job
 * without a limit reserves nothing, so limits on others never hold it up.
 * @param {JobLimits} limits - Local bounds
 * @param {number} total - CPUs available to jobs
 * @param {{reservedCores?:number|null,metadata?:Record<string,unknown>}[]} jobs - Local leases
 * @returns {{free:number,defaultCores:number|null,ceiling:number}} Lease offer
 */
export function cpuOffer(limits, total, jobs) {
  const cap = limits.cpuQuota
    ? Number.parseInt(limits.cpuQuota, 10) / 100
    : null;
  const ceiling = Math.min(cap ?? 9999.99, total);
  const configured = limits.cpuCores ?? cap;
  const defaultCores = configured ? Math.min(configured, ceiling) : null;
  let free = Math.round(total * 100);
  for (const job of jobs) {
    const cores =
      job.reservedCores === undefined
        ? requestedCores(job.metadata?.cpu, { defaultCores, ceiling })
        : job.reservedCores;
    free -= Math.round((cores ?? 0) * 100);
  }
  return { free: Math.max(0, free / 100), defaultCores, ceiling };
}

/** Translate the validated CPU request to systemd units only at launch.
 * @param {JobLimits} limits - Local settings
 * @param {unknown} input - Stored job override
 * @param {number} [total] - CPUs on this node
 * @param {number|null} [reserved] - Lease reservation before any change in settings
 * @returns {{cpuQuota:string|null, cpuAffinity?:string,cores:number|null}} Launch settings
 */
export function jobCpu(limits, input, total = 9999.99, reserved) {
  const offer = cpuOffer(limits, total, []);
  const cores =
    reserved === undefined
      ? requestedCores(input, offer)
      : Math.min(reserved ?? offer.ceiling, offer.ceiling);
  const capped = reserved === null && !limits.cpuQuota ? null : cores;
  return {
    cores: capped,
    cpuQuota: capped === null ? null : `${Math.round(capped * 100)}%`,
    cpuAffinity: jobCpuSchema.safeParse(input).data?.affinity,
  };
}
