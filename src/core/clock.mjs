import { DAY_MS } from './constants.mjs';

/** @import { Clock, StoreClock } from './types.d.ts' */

/**
 * The wall clock of this process.
 *
 * @returns {Clock} A clock that reads `Date.now()`
 */
export const createClock = () => ({
  /**
   * Reads the wall clock.
   *
   * @returns {number} Milliseconds since the epoch
   */
  now: () => Date.now(),
});

/**
 * A clock that follows the shared store's clock. Cluster members compare
 * each other's lease expiries, so a member whose own clock runs ahead would
 * take over a lease that is still held, or reclaim a job that is still
 * running. `sync()` measures the offset to the store (halving the round trip)
 * and should run periodically.
 *
 * @param {{ base: Clock, read: () => Promise<number> }} options - The local
 * clock, and a reader of the store's current time in ms
 * @returns {StoreClock} A clock offset to the store's time
 */
export const createStoreClock = ({ base, read }) => {
  let offset = 0;

  return {
    /**
     * Reads the local clock, corrected by the last measured offset.
     *
     * @returns {number} The store's time in ms since the epoch
     */
    now: () => base.now() + offset,

    /**
     * Measures the offset to the store, halving the round trip.
     *
     * @returns {Promise<number>} The new offset in ms
     */
    async sync() {
      const before = base.now();
      const storeNow = await read();
      const after = base.now();

      offset = Math.round(storeNow - (before + after) / 2);

      return offset;
    },
  };
};

/**
 * The start of the UTC day a timestamp falls in.
 *
 * @param {number} at - A timestamp in ms since the epoch
 * @returns {number} Midnight UTC of that day, in ms since the epoch
 */
export const startOfUtcDay = at => Math.floor(at / DAY_MS) * DAY_MS;
