/** @typedef {{ now: () => number }} Clock */

/** @returns {Clock} */
export function createClock() {
  return { now: () => Date.now() };
}

/**
 * A clock that follows the shared store's clock. Cluster members compare each other's lease expiries, so a member
 * whose own clock runs ahead would take over a lease that is still held, or reclaim a job that is still running.
 * `sync()` measures the offset to the store (halving the round trip) and should run periodically.
 * @param {{ base: Clock, read: () => Promise<number> }} options  `read`: the store's current time in ms
 */
export function createStoreClock({ base, read }) {
  let offset = 0;
  return {
    now: () => base.now() + offset,
    async sync() {
      const before = base.now();
      const storeNow = await read();
      const after = base.now();
      offset = Math.round(storeNow - (before + after) / 2);
      return offset;
    },
  };
}

/** @param {number} at */
export function startOfUtcDay(at) {
  return at - (at % 86_400_000);
}
