import { ORCHESTRATOR_ID } from './constants.mjs';
import { directorySize } from './directory-size.mjs';

/** @import { CpuRates, DiskSizes } from './types.d.ts' */

/**
 * Turns cumulative CPU time into a percentage between two readings per key.
 *
 * @param {() => number} now - The clock
 * @returns {CpuRates} The tracker
 */
export const createCpuRates = now => {
  /** @type {Map<string, { at: number, cpu: number }>} */
  const previous = new Map();

  return {
    /**
     * Records a reading and returns the rate since the last one.
     *
     * @param {string} key - Job id or the orchestrator
     * @param {number} cpuUsec - Cumulative CPU time in µs
     * @returns {number | null} CPU percent, null on a first or reset reading
     */
    rate(key, cpuUsec) {
      const at = now();
      const before = previous.get(key);
      previous.set(key, { at, cpu: cpuUsec });

      if (!before || at <= before.at || cpuUsec < before.cpu) {
        return null;
      }

      const share = (cpuUsec - before.cpu) / ((at - before.at) * 1000);

      return Math.round(share * 10_000) / 100;
    },

    /**
     * Drops the readings of jobs that are no longer running.
     *
     * @param {Set<string>} keys - The running jobs
     */
    keep(keys) {
      for (const key of previous.keys()) {
        if (key !== ORCHESTRATOR_ID && !keys.has(key)) {
          previous.delete(key);
        }
      }
    },

    /**
     * Drops one key's reading.
     *
     * @param {string} key - The key to forget
     */
    forget(key) {
      previous.delete(key);
    },
  };
};

/**
 * Worktree sizes, measured again only every `everyMs`.
 *
 * @param {() => number} now - The clock
 * @param {number} everyMs - How long a measurement is reused
 * @returns {DiskSizes} The cache
 */
export const createDiskSizes = (now, everyMs) => {
  /** @type {Map<string, { at: number, bytes: number | null }>} */
  const sizes = new Map();

  return {
    /**
     * A job's worktree size.
     *
     * @param {string} id - The job
     * @param {string | null} worktree - Its worktree
     * @returns {Promise<number | null>} Bytes on disk, null without a worktree
     */
    async size(id, worktree) {
      if (!worktree) {
        return null;
      }

      const cached = sizes.get(id);
      if (cached && now() - cached.at < everyMs) {
        return cached.bytes;
      }

      const bytes = await directorySize(worktree);
      sizes.set(id, { at: now(), bytes });

      return bytes;
    },

    /**
     * Drops the sizes of jobs that are no longer running.
     *
     * @param {Set<string>} keys - The running jobs
     */
    keep(keys) {
      for (const key of sizes.keys()) {
        if (!keys.has(key)) {
          sizes.delete(key);
        }
      }
    },
  };
};
