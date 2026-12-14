/** @import { ManualClock } from '#test/types.d.ts' */

/**
 * Creates a clock that only moves when a test tells it to, so time-based logic
 * is deterministic.
 *
 * @param {number} [start] - Initial time in epoch milliseconds (2026-01-01 UTC
 * by default)
 * @returns {ManualClock} The clock, with `advance` and `set` to move it
 */
export const createManualClock = (start = Date.UTC(2026, 0, 1)) => {
  let current = start;

  return {
    now: () => current,

    /**
     * Moves the clock forward.
     *
     * @param {number} ms - Milliseconds to add
     * @returns {number} The new time
     */
    advance(ms) {
      current += ms;
      return current;
    },

    /**
     * Jumps the clock to an absolute time.
     *
     * @param {number} ms - Epoch milliseconds
     * @returns {void}
     */
    set(ms) {
      current = ms;
    },
  };
};
