/**
 * Keeps the rows of reads in memory, between the code and the database.
 *
 * Only a page is answered from it (`cachePage`), and only from the tables of
 * `CACHED_TABLES`, so whatever changes something reads the database. The guards
 * of a page's GET do read kept `jobs` and `projects` rows.
 *
 * A kept answer is never older than a commit of this process: every write marks
 * the tables it changes when it is sent and again when it answered, and an
 * answer counts only if none of its tables was marked since before it was read.
 * Other processes are the driver's to notice (`confirm`).
 */
import { appendFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

import { CACHED_TABLES, STORE_CACHE_ENTRY_BYTES } from './constants.mjs';
import { cachingPage } from './page-reads.mjs';
import { copyOf, createShelf, keyOf, sizeOf } from './read-cache-entries.mjs';
import { createStatementReader, readCatalog } from './read-cache-sql.mjs';
import { createMarks, createWrites } from './read-cache-writes.mjs';

/**
 * @import {
 *   CachedRead,
 *   CacheMark,
 *   CacheParts,
 *   ReadCache,
 *   ReadCacheOptions,
 *   Statement,
 *   StoreCatalog,
 * } from './types.d.ts'
 */

/**
 * The tables a database has, read once and again after its schema changed.
 *
 * @param {ReadCacheOptions} options - Where to read them
 * @returns {CacheParts['schema']} The tables
 */
const createSchema = ({ driver, catalog }) => {
  /** @type {StoreCatalog | null} */
  let known = null;
  /** @type {Promise<StoreCatalog | null> | null} */
  let learning = null;
  let version = 0;

  /**
   * Reads the schema, and keeps it unless it changed meanwhile.
   *
   * @returns {Promise<StoreCatalog | null>} Null when it cannot be read
   */
  const load = async () => {
    const at = version;

    try {
      const read = await readCatalog(catalog(), driver);

      if (at !== version) {
        return null;
      }

      known = read;

      return read;
    } catch {
      return null;
    } finally {
      learning = null;
    }
  };

  return {
    /**
     * The tables, if they are known.
     *
     * @returns {StoreCatalog | null} Them
     */
    known: () => known,

    /**
     * The tables, read now if need be.
     *
     * @returns {Promise<StoreCatalog | null>} Null while they cannot be told
     */
    learn: () => (known ? Promise.resolve(known) : (learning ??= load())),

    /**
     * For a schema that may have changed.
     *
     * @returns {void}
     */
    forget() {
      version += 1;
      known = null;
      learning = null;
    },
  };
};

/**
 * Whether no other process changed the database, asked once for a request.
 *
 * @param {ReadCacheOptions['confirm']} confirm - Looks
 * @returns {(request: object | undefined) => Promise<boolean | undefined>}
 * What a read asks: true only when nothing else changed the database
 */
const createCheck = confirm => {
  /** @type {WeakMap<object, Promise<boolean | undefined>>} */
  const confirmed = new WeakMap();

  return async request => {
    if (!request) {
      return confirm(true);
    }

    const asked = confirmed.get(request) ?? confirm(false);
    confirmed.set(request, asked);
    const answer = await asked;

    // It could not look just now: a later read of the request may.
    if (answer === undefined) {
      confirmed.delete(request);
    }

    return answer;
  };
};

/**
 * The kept reads: whether a statement's answer may be kept, whether a kept one
 * still is the answer, and keeping one.
 *
 * @param {CacheParts & { held: () => boolean, ttlMs: number }} parts - The
 * cache's, and how long an entry may live
 * @returns {{ tablesOf: (sql: string) => Promise<string[] | null>,
 * current: (entry: CachedRead | undefined) => entry is CachedRead,
 * keep: (key: string, result: any, read: { since: CacheMark, tables: string[] })
 * => void }} Them
 */
const createKept = ({ statements, marks, shelf, schema, held, ttlMs }) => ({
  /**
   * The tables a read is of, if its answer may be kept.
   *
   * @param {string} sql - The statement
   * @returns {Promise<string[] | null>} Them, null when it may not
   */
  async tablesOf(sql) {
    const facts = statements(sql);
    let catalog = null;

    if (facts.cacheable) {
      catalog = await schema.learn();
    }

    const tables =
      catalog && facts.words.filter(word => catalog.tables.has(word));

    return tables?.length && tables.every(table => CACHED_TABLES.has(table))
      ? tables
      : null;
  },

  current:
    /** @type {(entry: CachedRead | undefined) => entry is CachedRead} */ (
      entry =>
        entry !== undefined &&
        !held() &&
        performance.now() - entry.since.at < ttlMs &&
        marks.unchanged(entry.since, entry.tables)
    ),

  /**
   * Keeps what a read returned, unless something changed since it began.
   *
   * @param {string} key - Its name
   * @param {any} result - What it returned
   * @param {{ since: CacheMark, tables: string[] }} read - When it began, and
   * what it read
   * @returns {void}
   */
  keep(key, result, { since, tables }) {
    if (held() || !marks.unchanged(since, tables)) {
      return;
    }

    const bytes = sizeOf(result) + 2 * key.length;

    if (bytes <= STORE_CACHE_ENTRY_BYTES) {
      shelf.set(key, { result: copyOf(result), bytes, since, tables });
    }
  },
});

/**
 * For tests: compares a kept answer with what the database just returned, and
 * writes down one that differs.
 *
 * @param {Pick<CacheParts, 'shelf'> & { kept: ReturnType<typeof createKept>,
 * check: ReturnType<typeof createCheck>, counts: { hits: number, misses:
 * number }, file: string }} cache - The cache's parts, and where differences go
 * @param {{ key: string, sql: string, since: CacheMark, entry: CachedRead |
 * undefined }} read - The read, when it began and what was kept then
 * @param {any} result - What the database returned
 * @returns {Promise<void>}
 */
const inspect = async (cache, { key, sql, since, entry }, result) => {
  const { kept, check, counts, file } = cache;
  const tables = await kept.tablesOf(sql);

  if (!tables) {
    return;
  }

  const sure = await check(undefined);

  if (!sure) {
    return;
  }

  if (kept.current(entry)) {
    counts.hits += 1;

    if (!isDeepStrictEqual(entry.result, result)) {
      const differs = { key, kept: entry.result, database: result };
      appendFileSync(file, `${JSON.stringify(differs)}\n`);
    }
  } else {
    counts.misses += 1;
  }

  kept.keep(key, result, { since, tables });
};

/**
 * For tests: reads the database whatever is kept, in the order and at the time
 * it would be read anyway. The comparison runs beside the caller, who so waits
 * no longer than without it.
 *
 * @param {Parameters<typeof inspect>[0] & Pick<CacheParts, 'marks'>} cache - The
 * cache's parts, and where differences go
 * @param {{ key: string, sql: string }} read - The read
 * @param {() => Promise<any>} load - Reads the database
 * @returns {Promise<any>} What the database returned
 */
const compare = async (cache, { key, sql }, load) => {
  const since = cache.marks.mark();
  const entry = cache.shelf.get(key);
  const result = await load();
  // A copy, as the caller may change the rows meanwhile.
  void inspect(cache, { key, sql, since, entry }, copyOf(result));

  return result;
};

/**
 * Reading through the cache.
 *
 * @param {CacheParts & { held: () => boolean, options: ReadCacheOptions }}
 * parts - The cache's
 * @returns {Pick<ReadCache, 'read' | 'stats'>} The reads and their numbers
 */
const createReads = parts => {
  const { marks, shelf, options } = parts;
  const { ttlMs = Infinity, verify } = options;
  const kept = createKept({ ...parts, ttlMs });
  const check = createCheck(options.confirm);
  const counts = { hits: 0, misses: 0, skipped: 0, unconfirmed: 0 };
  let looked = false;

  /**
   * Answers from memory, if what is kept still is the answer and no other
   * process changed the database. Others are only looked for when there is
   * something to answer with.
   *
   * @param {CachedRead | undefined} entry - What is kept for the read
   * @param {object | undefined} request - The request that reads
   * @returns {Promise<{ result: any } | null>} A copy of it, or null
   */
  const fromShelf = async (entry, request) => {
    if (!kept.current(entry)) {
      counts.misses += 1;

      return null;
    }

    const sure = await check(request);

    // The look may have dropped it, and a write may have come meanwhile.
    if (sure && kept.current(entry)) {
      counts.hits += 1;

      return { result: copyOf(entry.result) };
    }

    counts[sure ? 'misses' : 'unconfirmed'] += 1;

    return null;
  };

  return {
    /**
     * Answers a read: from memory for a page, when that is as good as the
     * database.
     *
     * @param {Statement} statement - The read
     * @param {() => Promise<any>} load - Reads the database
     * @returns {Promise<any>} The row or rows
     */
    async read({ kind, sql, params = [] }, load) {
      const request = cachingPage();
      // Only rows are read through here.
      const rows = /** @type {'all' | 'get'} */ (kind);
      const key = request || verify ? keyOf(rows, sql, params) : null;

      if (key && verify) {
        const found = { kept, check, marks, shelf, counts, file: verify };

        return compare(found, { key, sql }, load);
      }

      let tables = null;

      if (key) {
        tables = await kept.tablesOf(sql);
      }

      if (!key || !tables) {
        counts.skipped += request ? 1 : 0;

        return load();
      }

      // Once before anything is kept, so a later change by another shows.
      if (!looked) {
        looked = true;
        await check(request);
      }

      const answer = await fromShelf(shelf.get(key), request);

      if (answer) {
        return answer.result;
      }

      // Taken before the read, so a commit beside it leaves it unkept.
      const since = marks.mark();
      const result = await load();
      kept.keep(key, result, { since, tables });

      return result;
    },

    /**
     * What it holds and did.
     *
     * @returns {ReturnType<ReadCache['stats']>} The numbers
     */
    stats: () => ({ ...counts, ...shelf.size() }),
  };
};

/**
 * Makes the cache of one store.
 *
 * @param {ReadCacheOptions} options - The driver, how to read its catalog, how
 * to tell that no other process changed it, how long an entry may live, and for
 * tests the file that differences from the database go to
 * @returns {ReadCache} The cache
 */
export const createReadCache = options => {
  const parts = {
    statements: createStatementReader(),
    marks: createMarks(),
    shelf: createShelf(),
    schema: createSchema(options),
  };
  const { held, ...writes } = createWrites(parts);

  return { ...writes, ...createReads({ ...parts, held, options }) };
};
