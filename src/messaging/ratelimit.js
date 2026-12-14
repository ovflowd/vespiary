const HOUR_MS = 3_600_000;

/**
 * Sliding one-hour window per key.
 * @param {{ now: () => number }} clock
 */
export function createRateLimiter(clock) {
  /** @type {Map<string, number[]>} */
  const windows = new Map();

  /** @param {string} key */
  const recent = (key) => {
    const since = clock.now() - HOUR_MS;
    const kept = (windows.get(key) ?? []).filter((at) => at > since);
    windows.set(key, kept);
    return kept;
  };

  return {
    /**
     * Takes one slot if the key has had fewer than `perHour` in the last hour.
     * @param {string} key
     * @param {number} perHour
     */
    take(key, perHour) {
      const list = recent(key);
      if (list.length >= perHour) return false;
      list.push(clock.now());
      return true;
    },

    /**
     * Gives back the most recent slot of `key`: taken for a send that did not happen.
     * @param {string} key
     */
    release(key) {
      recent(key).pop();
    },

    /**
     * When the next slot frees up (now when one is free).
     * @param {string} key
     * @param {number} perHour
     */
    nextSlotAt(key, perHour) {
      const list = recent(key);
      if (list.length < perHour) return clock.now();
      return /** @type {number} */ (list[list.length - perHour]) + HOUR_MS;
    },

    /** @param {string} key */
    used(key) {
      return recent(key).length;
    },
  };
}

/** @typedef {ReturnType<typeof createRateLimiter>} RateLimiter */
