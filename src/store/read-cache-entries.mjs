/**
 * What the read cache keeps of a read: its name, a copy of its rows and about
 * how much they take.
 */
import {
  STORE_CACHE_BYTES,
  STORE_CACHE_ENTRIES,
  STORE_CACHE_ENTRY_BYTES,
  STORE_CACHE_PARAM_CHARS,
} from './constants.mjs';

/** @import { CachedRead, SqlValue } from './types.d.ts' */

/**
 * A value of a row for its own caller: JSON columns of PostgreSQL are objects.
 *
 * @param {unknown} value - The value
 * @returns {unknown} It, or a copy of it
 */
const ownValue = value =>
  value !== null && typeof value === 'object' ? structuredClone(value) : value;

/**
 * A copy of what a read returned, so no caller changes what the next one gets.
 *
 * @param {any} result - A row, the rows, or nothing
 * @returns {any} The copy
 */
export const copyOf = result => {
  if (Array.isArray(result)) {
    return result.map(copyOf);
  }

  if (!result) {
    return result;
  }

  const row = { ...result };

  for (const key in row) {
    row[key] = ownValue(row[key]);
  }

  return row;
};

/**
 * About how many bytes a value takes.
 *
 * @param {unknown} value - A value of a row
 * @returns {number} The bytes; endless for what a copy would not keep as it is
 */
const sizeOfValue = value => {
  if (typeof value === 'string') {
    return 2 * value.length + 16;
  }

  if (value === null || typeof value !== 'object') {
    return 16;
  }

  return ArrayBuffer.isView(value) || value instanceof Date
    ? Infinity
    : 2 * JSON.stringify(value).length + 64;
};

/**
 * About how many bytes a result takes, counted only until it is too large.
 *
 * @param {any} result - A row, the rows, or nothing
 * @returns {number} The bytes
 */
export const sizeOf = result => {
  let bytes = 64;

  for (const row of Array.isArray(result) ? result : [result ?? {}]) {
    bytes += 64;

    for (const key in row) {
      bytes += sizeOfValue(row[key]);
    }

    if (bytes > STORE_CACHE_ENTRY_BYTES) {
      break;
    }
  }

  return bytes;
};

/**
 * The name of a read, or null when its parameters are no key to keep.
 *
 * @param {'all' | 'get'} kind - One row or all
 * @param {string} sql - The statement
 * @param {SqlValue[]} params - Its parameters
 * @returns {string | null} The name
 */
export const keyOf = (kind, sql, params) => {
  const plain = params.every(
    value =>
      value === null ||
      typeof value === 'string' ||
      typeof value === 'boolean' ||
      Number.isFinite(value)
  );

  if (!plain) {
    return null;
  }

  const values = JSON.stringify(params);

  return values.length > STORE_CACHE_PARAM_CHARS
    ? null
    : `${kind}\0${sql}\0${values}`;
};

/**
 * The entries, the least lately used first, within their bounds.
 *
 * @returns {{ get: (key: string) => CachedRead | undefined, set: (key: string,
 * entry: CachedRead) => void, drop: (key: string) => void, clear: () => void,
 * size: () => { entries: number, bytes: number } }} The shelf
 */
export const createShelf = () => {
  /** @type {Map<string, CachedRead>} */
  const entries = new Map();
  let bytes = 0;

  /**
   * Takes an entry out.
   *
   * @param {string} key - Its name
   * @returns {void}
   */
  const drop = key => {
    bytes -= entries.get(key)?.bytes ?? 0;
    entries.delete(key);
  };

  return {
    drop,

    /**
     * Finds an entry, and counts it as used.
     *
     * @param {string} key - Its name
     * @returns {CachedRead | undefined} It
     */
    get(key) {
      const entry = entries.get(key);

      if (entry) {
        entries.delete(key);
        entries.set(key, entry);
      }

      return entry;
    },

    /**
     * Keeps an entry, and puts out as many old ones as it needs.
     *
     * @param {string} key - Its name
     * @param {CachedRead} entry - It
     * @returns {void}
     */
    set(key, entry) {
      drop(key);
      entries.set(key, entry);
      bytes += entry.bytes;

      for (const oldest of entries.keys()) {
        if (bytes <= STORE_CACHE_BYTES && entries.size <= STORE_CACHE_ENTRIES) {
          return;
        }

        drop(oldest);
      }
    },

    /**
     * Puts everything out.
     *
     * @returns {void}
     */
    clear() {
      entries.clear();
      bytes = 0;
    },

    /**
     * How much is kept.
     *
     * @returns {{ entries: number, bytes: number }} Entries and bytes
     */
    size: () => ({ entries: entries.size, bytes }),
  };
};
