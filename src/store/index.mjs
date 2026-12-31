import { invalid } from '#core/errors.mjs';

import { STORE_TIME_SQL } from './constants.mjs';
import { openPostgresStore } from './postgres.mjs';
import { openSqliteStore } from './sqlite.mjs';

/** @import { OpenStoreOptions, Store } from './types.d.ts' */

/**
 * Opens the store a bootstrap config names.
 *
 * @param {OpenStoreOptions} options - The driver and where its data lives:
 * SQLite takes `path` (or `url` as a path or `:memory:`), postgres a `url`
 * @returns {Store} The open store
 */
export const openStore = options => {
  // For tests: every eligible read of every store is compared with the
  // database, and what differs goes to this file (`read-cache.mjs`).
  const verify = process.env.VESPIARY_TEST_CACHE_VERIFY;
  const cache = verify ? true : options.cache;

  if (options.driver === 'sqlite') {
    const path = options.path ?? options.url;

    if (!path) {
      throw invalid('sqlite store needs a path');
    }

    return openSqliteStore({
      path,
      synchronous: options.synchronous,
      readers: options.readers,
      onFailure: options.onFailure,
      cache,
      verify,
    });
  }

  if (options.driver === 'postgres') {
    if (!options.url) {
      throw invalid('postgres store needs a url');
    }

    return openPostgresStore({
      url: options.url,
      schema: options.schema,
      log: options.log,
      cache,
      announce: options.announce,
      verify,
    });
  }

  throw invalid(`unknown store driver: ${String(options.driver)}`);
};

/**
 * Throws when the store does not answer a trivial query.
 *
 * @param {Store} store - The store to check
 * @returns {Promise<void>}
 */
export const pingStore = async store => {
  await store.get('SELECT 1 AS ok');
};

/**
 * Reads the database server's clock, which every member of a shared store
 * agrees on.
 *
 * @param {Store} store - The store to ask
 * @returns {Promise<number>} The store's current time in epoch ms
 */
export const readStoreTime = async store => {
  const row = await store.get(STORE_TIME_SQL[store.driver]);

  return Number(row?.now);
};
