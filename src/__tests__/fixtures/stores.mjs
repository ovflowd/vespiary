import { randomBytes } from 'node:crypto';
import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SQLITE_FILE_MODE } from '#store/constants.mjs';
import { openStore } from '#store/index.mjs';
import { migrate } from '#store/migrate.mjs';

/**
 * @import {
 *   StoreDriver,
 *   TestStore,
 *   TestStoreOptions,
 * } from '#test/types.d.ts'
 */

/**
 * Set to a postgres URL (e.g. postgres://user:pass@127.0.0.1:5432/db) to run
 * the store tests against postgres too.
 */
export const PG_URL = process.env.VESPIARY_TEST_PG_URL;

/**
 * Drivers to run driver-parametrized tests against: always sqlite, postgres
 * when VESPIARY_TEST_PG_URL is set.
 */
export const DRIVERS = /** @type {StoreDriver[]} */ (
  PG_URL ? ['sqlite', 'postgres'] : ['sqlite']
);

/**
 * Wraps a store and its teardown so tests can either call `cleanup()` or
 * declare it with `await using`.
 *
 * @param {TestStore['store']} store - The opened store
 * @param {string | null} path - The SQLite file, null for postgres
 * @param {() => Promise<void>} cleanup - Closes the store and removes what
 * backs it
 * @returns {TestStore} The disposable test store
 */
const disposableStore = (store, path, cleanup) => ({
  store,
  path,
  cleanup,
  [Symbol.asyncDispose]: cleanup,
});

/**
 * Migrates one sqlite store, whose file every migrated store of this test
 * process starts from: running the migrations for each took most of the time.
 *
 * @returns {Promise<Buffer>} The closed database file
 */
const migrateTemplate = async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'vespiary-store-'));
  const path = join(dir.path, 'template.db');
  const store = openStore({ driver: 'sqlite', path });
  await migrate(store);
  await store.close();
  const bytes = await readFile(path);
  return bytes;
};

/** @type {Promise<Buffer> | undefined} */
let template;

/**
 * Opens a sqlite store in a fresh temp directory.
 *
 * @param {TestStoreOptions} options - Whether to migrate
 * @returns {Promise<TestStore>} The store, removed with its directory on
 * cleanup
 */
const createSqliteStore = async options => {
  const dir = await mkdtempDisposable(join(tmpdir(), 'vespiary-store-'));
  const path = join(dir.path, 'test.db');

  if (options.migrate ?? true) {
    template ??= migrateTemplate();
    const bytes = await template;
    await writeFile(path, bytes, { mode: SQLITE_FILE_MODE });
  }

  const store = openStore({ driver: 'sqlite', path });

  return disposableStore(store, path, async () => {
    await store.close();
    await dir.remove();
  });
};

/**
 * Isolates connections opened independently by successive daemons.
 *
 * @param {string} url - PostgreSQL test database
 * @returns {Promise<AsyncDisposable & {url: string}>} Schema-scoped URL
 */
export const createTestSchema = async url => {
  const schema = `vsp_test_${randomBytes(6).toString('hex')}`;
  const admin = openStore({ driver: 'postgres', url });
  const scoped = new URL(url);
  scoped.searchParams.set('options', `-c search_path=${schema}`);
  try {
    await admin.exec(`CREATE SCHEMA ${schema}`);
  } catch (error) {
    await admin.close();
    throw error;
  }
  return {
    url: scoped.href,
    async [Symbol.asyncDispose]() {
      try {
        await admin.exec(`DROP SCHEMA ${schema} CASCADE`);
      } finally {
        await admin.close();
      }
    },
  };
};

/**
 * Opens a postgres store in a throwaway schema of the VESPIARY_TEST_PG_URL
 * database.
 *
 * @param {string} url - The postgres URL
 * @param {TestStoreOptions} options - Whether to migrate
 * @returns {Promise<TestStore>} The store, whose schema is dropped on cleanup
 */
const createPostgresStore = async (url, options) => {
  await using resources = new AsyncDisposableStack();
  const schema = await createTestSchema(url);
  resources.use(schema);
  const store = openStore({ driver: 'postgres', url: schema.url });
  resources.defer(() => store.close());

  if (options.migrate ?? true) {
    await migrate(store);
  }

  const cleanup = resources.move();
  return disposableStore(store, null, () => cleanup.disposeAsync());
};

/**
 * Opens a fresh, migrated store: sqlite in a temp dir, or a throwaway postgres
 * schema.
 *
 * @param {StoreDriver} driver - Which store to open
 * @param {TestStoreOptions} [options] - Pass `migrate: false` to get an empty
 * database
 * @returns {Promise<TestStore>} The store with its teardown
 */
export const createTestStore = async (driver, options = {}) => {
  if (driver === 'sqlite') {
    return createSqliteStore(options);
  }

  if (!PG_URL) {
    throw new Error('VESPIARY_TEST_PG_URL is not set');
  }

  return createPostgresStore(PG_URL, options);
};
