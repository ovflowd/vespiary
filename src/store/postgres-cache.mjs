/**
 * The read cache of a PostgreSQL store. Other servers write there with nothing
 * that says so, so it is only on while this process is alone.
 */
import { randomUUID } from 'node:crypto';

import {
  PG_CACHE_HOLD_MS,
  PG_CACHE_LEAD_MS,
  PG_CACHE_OFF_MS,
  PG_CACHE_TTL_MS,
} from './constants.mjs';
import { toPostgresPlaceholders } from './placeholders.mjs';
import { createReadCache } from './read-cache.mjs';

/** @import { QueryConfig } from 'pg' */
/** @import { PostgresCacheOptions, Queryable, ReadCache } from './types.d.ts' */

/** The look is planned once for each connection, not at every page. */
const LOOK_NAME = 'vespiary_cache_look';

/** Changed by every process that says it writes, before it does. */
const MARK = `INSERT INTO kv (namespace, key, value, updated_at) VALUES ('store', 'writer', ?, ?)
  ON CONFLICT (namespace, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`;

/**
 * One statement: who else is on the database, and whether one came since the
 * last look. PostgreSQL hides the type of another role's connection from a role
 * without `pg_read_all_stats`, and autovacuum workers have no user.
 *
 * @param {string} others - Which connections count as others
 * @returns {string} The query
 */
const look = others => `SELECT
  (SELECT value FROM kv WHERE namespace = 'store' AND key = 'writer') AS mark,
  (SELECT COUNT(*) FROM nodes WHERE role <> 'satellite'
    AND last_seen_at > (EXTRACT(EPOCH FROM now()) * 1000)::bigint - ?) AS leads,
  (SELECT COUNT(*) FROM pg_stat_activity WHERE datname = current_database()
    AND usesysid IS NOT NULL AND COALESCE(backend_type, 'client backend') = 'client backend'
    AND pid <> ALL(?::int[])${others}) AS strangers`;

/**
 * Changes the mark, so a daemon that kept rows of the database drops them.
 *
 * @param {Queryable} db - Past the cache, or a transaction
 * @returns {Promise<unknown>} Once it is written
 */
export const markWriter = db =>
  db.run(MARK, [JSON.stringify(randomUUID()), Date.now()]);

/**
 * Says, once, that this process writes to the database, so one that kept rows
 * drops them. Tried again while the database has no `kv` yet.
 *
 * @param {Queryable} db - Past the cache
 * @returns {() => Promise<void>} To be awaited before a write
 */
export const createAnnouncement = db => {
  /** @type {Promise<void> | undefined} */
  let said;

  /**
   * Changes the mark.
   *
   * @returns {Promise<void>}
   */
  const say = async () => {
    try {
      await markWriter(db);
    } catch {
      said = undefined;
    }
  };

  return () => (said ??= say());
};

/**
 * Makes the cache.
 *
 * @param {PostgresCacheOptions} options - The store past the cache, how to send
 * a named statement, the server processes of its own connections, and for tests
 * where differences go and the name the connections of this process carry
 * @returns {ReadCache} The cache, whose `stats` also say why it is off
 */
export const createPostgresCache = ({ db, ask, processes, name, verify }) => {
  /** @type {unknown} */
  let mark;
  /** @type {string | null} */
  let off = null;
  let lookedAt = 0;
  // Tests share one database, each in a schema of its own.
  const text = toPostgresPlaceholders(
    look(verify ? ' AND application_name = ?' : '')
  );
  const cache = createReadCache({
    driver: 'postgres',
    /**
     * The catalog is read past the cache.
     *
     * @returns {Queryable} The store's queries
     */
    catalog: () => db,
    ttlMs: PG_CACHE_TTL_MS,
    verify,
    /**
     * Drops everything when another process writes or wrote.
     *
     * @param {boolean} wait - For tests: look, however lately it did
     * @returns {Promise<boolean>} False while this one is not alone, or when
     * that cannot be told
     */
    async confirm(wait) {
      // While others are there, asking for every page would only add to it.
      if (off && !wait && performance.now() - lookedAt < PG_CACHE_OFF_MS) {
        return false;
      }

      let row;
      try {
        const result = await ask({
          name: LOOK_NAME,
          text,
          values: [PG_CACHE_LEAD_MS, processes(), ...(verify ? [name] : [])],
        });
        row = result.rows[0];
      } catch {
        off = 'the database cannot be asked who else is there';
        lookedAt = performance.now();

        return false;
      }

      const was = off;
      off = null;
      lookedAt = performance.now();

      if (Number(row?.leads) > 1) {
        off = 'another server uses this database';
      } else if (Number(row?.strangers) > 0) {
        off = 'other connections are open to this database';
      }

      // What was kept while alone, and what was read while others were there.
      if (Boolean(off) !== Boolean(was) || row?.mark !== mark) {
        cache.clear();
        mark = row?.mark;
      }

      return off === null;
    },
  });

  return {
    ...cache,

    /**
     * What it holds and did, and why it is off.
     *
     * @returns {ReturnType<ReadCache['stats']>} The numbers
     */
    stats: () => ({ ...cache.stats(), off }),
  };
};

/**
 * For a write or a commit that got no answer: the server may still save it.
 *
 * @param {ReadCache | undefined} cache - The cache
 * @returns {void}
 */
export const holdCache = cache => cache?.hold(PG_CACHE_HOLD_MS);
