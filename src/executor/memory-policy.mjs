const MIB = 2 ** 20;
const MARGIN = 256 * MIB;
const GROWTH = 1024 * MIB;
const PSI_SETTLES_AFTER = 30_000;
const GRANT_HELD_FOR = 120_000;
/** PSI some avg10 of a job that is barely making progress. */
const STALLED_PSI = 40;

/** Smaller changes are not worth a controller write. */
const MIN_CHANGE = 64 * MIB;

/**
 * @typedef {object} MemoryDemand
 * @property {number|null} current - Memory charged to the job
 * @property {number|null} unreclaimable - Memory the kernel cannot take back
 * @property {number|null} softLimit - Effective `memory.high`, null when unset
 * @property {number} estimate - Launch reservation
 * @property {number} ceiling - Hard limit
 * @property {number} growth - Bytes already reserved above current usage
 */

/**
 * The lowest soft limit a job can run under without stalling.
 * @param {number} unreclaimable - Memory the kernel cannot take back
 * @returns {number}
 * Bytes of unreclaimable memory plus the minimum working margin.
 */
export const softFloor = unreclaimable =>
  unreclaimable + Math.max(MARGIN, Math.floor(unreclaimable * 0.1));

/**
 * Whether a job stalls because of its own soft limit, whatever the node has
 * left. A job at its limit that only drops spare file cache is fine.
 * @param {Pick<MemoryDemand, 'current'|'unreclaimable'|'softLimit'|'ceiling'> & {psi:number|null}} job - Job sample
 * @param {number} threshold - PSI some avg10 that counts as a stall
 * @returns {boolean}
 * False when the observed usage is below the soft-limit threshold.
 */
export const heldByLimit = (
  { current, unreclaimable, softLimit, ceiling, psi },
  threshold
) => {
  if (current === null || softLimit === null || softLimit >= ceiling) {
    return false;
  }
  return (
    current >= softLimit * 0.97 &&
    (unreclaimable === null ||
      softFloor(unreclaimable) > softLimit ||
      (psi ?? 0) >= threshold)
  );
};

/**
 * Whether a held job is barely running, rather than slowed now and then while
 * its file cache is dropped.
 * @param {boolean} held - Its own soft limit holds it back
 * @param {number|null} psi - Its PSI some avg10
 * @returns {boolean}
 * True only when a held job also crosses the sustained-stall threshold.
 */
export const stalledByLimit = (held, psi) => held && (psi ?? 0) >= STALLED_PSI;

/**
 * PSI averages keep reporting a stall for a while after it ended.
 * @param {number|undefined} heldAt - When a job was last held by its limit
 * @param {number} now - Sampling time
 * @returns {boolean} False once the PSI averaging window has settled.
 */
export const explainsPsi = (heldAt, now) =>
  heldAt !== undefined && now - heldAt < PSI_SETTLES_AFTER;

/**
 * Tell a shortage from a stall. A breached reserve or a full pool is a shortage
 * at once. PSI only counts when little memory is left, and says nothing about
 * the node while a job's own limit explains it.
 * @param {object} reading - Node counters
 * @param {number|null} reading.psi - Host PSI some avg10
 * @param {number|null} reading.poolPsi - Slice PSI some avg10
 * @param {number} reading.threshold - `swarm.memory.pressureAvg10`
 * @param {{total:number,available:number}} reading.host - Host memory
 * @param {number} reading.reserve - Kept for the host
 * @param {number} reading.used - Pool usage
 * @param {number} reading.max - Pool ceiling
 * @param {boolean} reading.selfInflicted - A job's own limit explains the PSI
 * @returns {'ok'|'limit'|'pressure'} `limit` holds admission without
 * throttling or freezing anything
 */
export const assessMemory = ({
  psi,
  poolPsi,
  threshold,
  host,
  reserve,
  used,
  max,
  selfInflicted,
}) => {
  const spare = host.available - reserve;
  if (spare < 0 || used >= max) {
    return 'pressure';
  }
  const stalled = Math.max(psi ?? 0, poolPsi ?? 0) >= threshold;
  const scarce =
    spare < Math.max(reserve, host.total * 0.1) || max - used < max * 0.1;
  if (!stalled || !scarce) {
    return 'ok';
  }
  return selfInflicted ? 'limit' : 'pressure';
};

/**
 * A tighter soft limit that frees memory or takes back unused room to grow,
 * without stalling the job right away. Only a share of the memory left bounds
 * it further: jobs growing into their margins must not use up the node.
 * @param {Pick<MemoryDemand, 'current'|'unreclaimable'|'softLimit'|'ceiling'>} job - Job sample
 * @param {number} [share] - Bytes the job may still take in a shortage
 * @returns {number|null} Bytes, or null when the limit is already tight
 */
export const throttledLimit = (
  { current, unreclaimable, softLimit, ceiling },
  share = Infinity
) => {
  if (current === null || unreclaimable === null) {
    return null;
  }
  const target = Math.floor(
    Math.min(
      Math.max(current * 0.75, softFloor(unreclaimable)),
      current + share
    )
  );
  return (softLimit ?? ceiling) - target >= MIN_CHANGE ? target : null;
};

/**
 * A higher soft limit paid for by memory nobody else was promised.
 * @param {MemoryDemand} job - Job sample
 * @param {number} room - Memory left for growth, without the job's own share
 * @returns {number|null} Bytes, or null when there is nothing to grant
 */
export const raisedLimit = (
  { current, softLimit, estimate, ceiling, growth },
  room
) => {
  if (current === null || softLimit === null) {
    return null;
  }
  const wanted = Math.max(
    estimate,
    current + Math.max(GROWTH, Math.floor(current * 0.25))
  );
  const target = Math.floor(
    Math.min(wanted, ceiling, current + growth + Math.max(0, room))
  );
  return target - softLimit >= MIN_CHANGE ||
    (target === ceiling && target > softLimit)
    ? target
    : null;
};

/**
 * The raised limit other jobs must leave room for, until usage had time to
 * reach it.
 * @param {number|null} softLimit - Effective soft limit
 * @param {number|undefined} raisedAt - When it was last raised
 * @param {number} now - Sampling time
 * @returns {number} Zero once the grant has had time to affect measured usage.
 */
export const grantedLimit = (softLimit, raisedAt, now) =>
  raisedAt !== undefined && now - raisedAt < GRANT_HELD_FOR
    ? (softLimit ?? 0)
    : 0;

/**
 * Bytes to keep free for a job that may still grow into what it was given.
 * @param {{current:number|null,estimate:number,ceiling:number,growing:boolean,granted?:number}} job - Job sample
 * @returns {number}
 * Zero when measurements already cover the applicable estimate and grant.
 */
export const growthReserve = ({
  current,
  estimate,
  ceiling,
  growing,
  granted = 0,
}) => {
  if (current === null) {
    return ceiling;
  }

  const expected = growing ? estimate : 0;
  return Math.max(0, expected - current, granted - current);
};

/**
 * Memory running jobs may still grow into. File cache of a job is not free: the
 * job can turn it into memory it keeps, within the limit it already has. The
 * host counts that cache as available, so it is taken out there. Usage creeps
 * past soft limits, so a little of the pool stays back: a pool promised in full
 * would end in an OOM kill.
 * @param {{available:number}} host - Host memory
 * @param {{max:number,reserve:number,used:number,reserved:number}} pool - Pool usage
 * @param {number} cache - File cache charged to the pool's jobs
 * @returns {number}
 * Additional bytes after reservations, bounded by both host and pool.
 */
export const growthRoom = (host, { max, reserve, used, reserved }, cache) =>
  Math.max(
    0,
    Math.min(max * 0.98 - used, host.available - reserve - cache) - reserved
  );
