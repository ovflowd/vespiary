/**
 * Drops the oldest entries of an insertion-ordered set or map until at most
 * `limit` remain, so it can serve as a bounded memory.
 *
 * @template T
 * @param {Set<T> | Map<T, unknown>} collection - Set or map to trim in place
 * @param {number} limit - Most entries kept
 * @returns {void}
 */
export const trimOldest = (collection, limit) => {
  for (const key of collection.keys()) {
    if (collection.size <= limit) {
      return;
    }

    collection.delete(key);
  }
};
