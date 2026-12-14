import { HOUR_MS } from '#core/constants.mjs';

/** @import { Clock, RateLimiter } from './types.d.ts' */

/**
 * Creates a rate limiter with a sliding one-hour window per key.
 *
 * @param {Clock} clock - Time source
 * @returns {RateLimiter} The limiter
 */
export const createRateLimiter = clock => {
  /** @type {Map<string, number[]>} */
  const windows = new Map();

  /**
   * The send times of `key` within the last hour; older ones are forgotten.
   *
   * @param {string} key - Budget key
   * @returns {number[]} The live window, oldest first
   */
  const recent = key => {
    const since = clock.now() - HOUR_MS;
    const kept = (windows.get(key) ?? []).filter(at => at > since);

    windows.set(key, kept);

    return kept;
  };

  return {
    /**
     * Takes one slot if the key has had fewer than `perHour` in the last hour.
     *
     * @param {string} key - Budget key
     * @param {number} perHour - Slots per hour
     * @returns {boolean} True when a slot was taken
     */
    take(key, perHour) {
      const list = recent(key);

      if (list.length >= perHour) {
        return false;
      }

      list.push(clock.now());

      return true;
    },

    /**
     * Gives back the most recent slot of `key`: taken for a send that did not
     * happen.
     *
     * @param {string} key - Budget key
     * @returns {void}
     */
    release(key) {
      recent(key).pop();
    },

    /**
     * When the next slot frees up (now when one is free).
     *
     * @param {string} key - Budget key
     * @param {number} perHour - Slots per hour
     * @returns {number} Epoch milliseconds of the next free slot
     */
    nextSlotAt(key, perHour) {
      const list = recent(key);

      if (list.length < perHour) {
        return clock.now();
      }

      return /** @type {number} */ (list.at(-perHour)) + HOUR_MS;
    },

    /**
     * How many slots `key` used in the last hour.
     *
     * @param {string} key - Budget key
     * @returns {number} Slots taken within the window
     */
    used(key) {
      return recent(key).length;
    },
  };
};
