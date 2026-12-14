/**
 * Manually advanced clock for tests.
 * @param {number} [start]
 */
export function createManualClock(start = Date.UTC(2026, 0, 1)) {
  let current = start;
  return {
    now: () => current,
    /** @param {number} ms */
    advance(ms) {
      current += ms;
      return current;
    },
    /** @param {number} ms */
    set(ms) {
      current = ms;
    },
  };
}
