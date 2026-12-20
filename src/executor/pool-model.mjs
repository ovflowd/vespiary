import { memoryBytes } from './limits.mjs';

/** @import { ExecutorRuntime } from './types.d.ts' */

/**
 * Resolve an absolute size or host percentage to bytes.
 * @param {string} value - Validated capacity setting
 * @param {number} total - Host or enclosing cgroup size
 */
export const resolveMemory = (value, total) =>
  value.endsWith('%')
    ? Math.floor((total * Number(value.slice(0, -1))) / 100)
    : memoryBytes(value);

/**
 * Calculate additional headroom without charging measured job memory twice.
 * @param {{total:number,available:number,creditAnonymous?:boolean}} host - Effective host reading
 * @param {{max:number,reserve:number,sliceUsage:number|null}} pool - Slice cap, reserve and measured usage
 * @param {{current:number|null,anonymous:number|null,estimate:number,ceiling:number,growing:boolean}[]} jobs - Local leases
 */
export const poolHeadroom = (host, { max, reserve, sliceUsage }, jobs) => {
  let measured = 0;
  let reserved = 0;
  let cache = 0;
  for (const { current, anonymous, estimate, ceiling, growing } of jobs) {
    if (current === null) {
      reserved += ceiling;
    } else if (growing) {
      reserved += Math.max(0, estimate - current);
    }
    measured += current ?? 0;
    // The slice charges all memory, but MemAvailable can include file cache.
    // A daemon's enclosing cgroup can be tighter and exclude some job units.
    const credit =
      host.creditAnonymous !== false &&
      current !== null &&
      anonymous !== null &&
      anonymous <= current
        ? anonymous
        : 0;
    cache += (current ?? 0) - credit;
  }
  const used = Math.max(measured, sliceUsage ?? 0);
  const poolFree = Math.max(0, max - used - reserved);
  const hostFree = Math.max(0, host.available - reserve - reserved - cache);
  return { used, reserved, poolFree, free: Math.min(poolFree, hostFree) };
};

/**
 * Allow one launch ramp at a time until measurements become representative.
 * @param {ExecutorRuntime['tracked'] extends Map<string,infer T> ? T : never} item - Local lease
 * @param {number} now - Sampling time
 */
export const rampingUp = (item, now) =>
  !item.pid ||
  item.state.launchedAt === null ||
  now - item.state.launchedAt < 15_000;

/**
 * An unset per-job limit leaves half the pool as a safety margin for peers.
 * @param {string|null} configured - Explicit per-job ceiling
 * @param {number} max - Pool ceiling
 */
export const jobCeiling = (configured, max) =>
  Math.max(
    1,
    Math.min(max, configured ? memoryBytes(configured) : Math.floor(max / 2))
  );

/**
 * Stop reserving growth once the attempt has reached its estimate.
 * @param {number|null} launchedAt - Launch timestamp
 * @param {number} now - Sampling time
 * @param {number} peak - Highest measured usage
 * @param {number} estimate - Launch estimate
 */
export const growing = (launchedAt, now, peak, estimate) =>
  launchedAt !== null &&
  now >= launchedAt &&
  now - launchedAt < 120_000 &&
  peak < estimate;

/**
 * Count pool slots independently of the host guard on the lease offer.
 * @param {number} poolFree - Uncommitted pool bytes
 * @param {number} estimate - Candidate size
 * @param {{cpu:number,limit:number,running:number}} counts - Load budget, job limit and held leases
 */
export const poolSlots = (poolFree, estimate, { cpu, limit, running }) => ({
  memory: Math.floor(poolFree / Math.max(1, estimate)),
  cpu,
  limit: Math.max(0, limit - running),
});
