import { readForPage } from '#store/page-reads.mjs';

import {
  PAGE_CACHE_ENTRIES,
  PAGE_CACHE_FRESH_MS,
  PAGE_CACHE_MAX_BYTES,
  PAGE_CACHE_SLOW_MS,
  PAGE_CACHE_STALE_MS,
} from './constants.mjs';

/** @import { Clock } from '#core/types.d.ts' */
/** @import { PageCache } from './types.d.ts' */

/**
 * Keeps the finished JSON of slow pages in memory. Only routes may use it: what
 * it holds can be old, so nothing may decide by it.
 *
 * An entry is named by the page, the projects its numbers are of and the query,
 * and that must be all the answer depends on. A caller whose projects change
 * asks under another name at once. A page whose answer depends on the person
 * has to put the person in `params`.
 *
 * @param {{ clock: Clock, onError: (error: unknown) => void }} options - The
 * clock, and who hears of a failed computation nobody waited for
 * @returns {PageCache} The cache
 */
export const createPageCache = ({ clock, onError }) => {
  /** @type {Map<string, { asOf: number, json: string }>} Oldest first */
  const entries = new Map();
  /** @type {Set<string>} */
  const refreshing = new Set();

  /**
   * Computes a page, and keeps it if that was slow: a fast one is better
   * answered with what is true now.
   *
   * @param {string} name - The entry
   * @param {() => Promise<Record<string, unknown>>} compute - The page
   * @returns {Promise<string>} It as JSON
   */
  const compose = async (name, compute) => {
    const asOf = clock.now();
    const answer = await compute();
    const json = JSON.stringify({ ...answer, asOf });
    const now = clock.now();
    const known = entries.get(name);

    // One that started later has finished first.
    if (known && known.asOf > asOf && known.asOf <= now) {
      return json;
    }

    entries.delete(name);

    if (
      now - asOf >= PAGE_CACHE_SLOW_MS &&
      Buffer.byteLength(json) <= PAGE_CACHE_MAX_BYTES
    ) {
      entries.set(name, { asOf, json });

      if (entries.size > PAGE_CACHE_ENTRIES) {
        const [oldest] = entries.keys();

        entries.delete(/** @type {string} */ (oldest));
      }
    }

    return json;
  };

  /**
   * Computes a page again for whoever asks next.
   *
   * @param {string} name - The entry
   * @param {() => Promise<Record<string, unknown>>} compute - The page
   * @returns {Promise<void>}
   */
  const refresh = async (name, compute) => {
    refreshing.add(name);

    try {
      // The request that started this is answered by now, and its later reads
      // would wait in line with the writes.
      await readForPage(() => compose(name, compute));
    } catch (error) {
      onError(error);
    } finally {
      refreshing.delete(name);
    }
  };

  return {
    /**
     * A page as JSON with `asOf`: kept if it was young enough, else computed.
     * One no longer fresh is answered at once and computed again behind.
     *
     * @param {string} page - The page
     * @param {readonly string[] | null} scope - The projects it is of, null
     * for every one
     * @param {Record<string, string | undefined>} params - The query as sent
     * @param {() => Promise<Record<string, unknown>>} compute - The page, of
     * exactly these projects and this query
     * @returns {Promise<string>} The JSON
     */
    async cached(page, scope, params, compute) {
      // No projects is `[]` and every project is `'*'`: never the same name.
      const name = JSON.stringify([page, scope?.toSorted() ?? '*', params]);
      const kept = entries.get(name);
      const age = kept ? clock.now() - kept.asOf : 0;

      // A clock set back would keep an entry young for as long as it jumped.
      if (!kept || age < 0 || age >= PAGE_CACHE_STALE_MS) {
        return compose(name, compute);
      }

      if (age >= PAGE_CACHE_FRESH_MS && !refreshing.has(name)) {
        refresh(name, compute);
      }

      return kept.json;
    },
  };
};
