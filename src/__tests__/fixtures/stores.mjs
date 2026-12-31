import { randomBytes } from 'node:crypto';
import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Pool } from 'pg';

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
 * A new sqlite store with every migration applied.
 *
 * @returns {Promise<Buffer>} The database file, made once per test process
 */
export const migratedDatabase = () => {
  template ??= migrateTemplate();
  return template;
};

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
    const bytes = await migratedDatabase();
    await writeFile(path, bytes, { mode: SQLITE_FILE_MODE });
  }

  const store = openStore({ driver: 'sqlite', path });

  // Its thread makes the files, which some tests look at.
  await store.get('SELECT 1');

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
 * A database of its own, where no other test is connected: the read cache is
 * off while others are.
 *
 * @param {string} url - PostgreSQL test database
 * @param {{ plainRole?: boolean }} [options] - `plainRole` gives it to a new
 * role without any right of its own, as an installation has
 * @returns {Promise<AsyncDisposable & { url: string, adminUrl: string }>} The
 * database, as its owner and as the test's role
 */
export const createTestDatabase = async (url, { plainRole } = {}) => {
  const name = `vsp_db_${randomBytes(6).toString('hex')}`;
  const admin = openStore({ driver: 'postgres', url });
  const adminUrl = new URL(url);
  adminUrl.pathname = `/${name}`;
  const owned = new URL(adminUrl);

  if (plainRole) {
    owned.username = name;
    owned.password = 'plain';
    await admin.exec(`CREATE ROLE ${name} LOGIN PASSWORD 'plain' NOSUPERUSER`);
  }

  await admin.exec(
    `CREATE DATABASE ${name}${plainRole ? ` OWNER ${name}` : ''}`
  );

  return {
    url: owned.href,
    adminUrl: adminUrl.href,
    async [Symbol.asyncDispose]() {
      await admin.exec(`DROP DATABASE ${name} WITH (FORCE)`);

      if (plainRole) {
        await admin.exec(`DROP ROLE ${name}`);
      }

      await admin.close();
    },
  };
};

/**
 * @typedef {object} MigratedSchema
 * @property {string} url - The database, with this schema as its search path
 * @property {string} name - The schema
 * @property {string} definition - What `readDefinition` gave once migrated
 * @property {{ table: string, rows: string }[]} seeds - The rows the
 * migrations wrote, as JSON
 */

/** @type {Pool | undefined} */
let admin;

/** @type {MigratedSchema[]} */
const idle = [];

/**
 * One connection for the upkeep of the schemas, which does not keep the test
 * process alive. The schemas are dropped when the process has nothing left to
 * do.
 *
 * @param {string} url - PostgreSQL test database
 * @returns {Pool} The connection
 */
const openAdmin = url => {
  if (!admin) {
    const pool = new Pool({
      connectionString: url,
      max: 1,
      allowExitOnIdle: true,
    });
    // A lost connection is opened again and is no matter of the running test.
    pool.on('error', () => {});
    admin = pool;
    process.on('beforeExit', async () => {
      // One by one: a schema takes hundreds of the server's locks.
      for (const { name } of idle.splice(0)) {
        await pool.query(`DROP SCHEMA ${name} CASCADE`);
      }
    });
  }
  return admin;
};

/**
 * Identifies the tables, columns, constraints, indexes, triggers and functions
 * of a schema. The `xmin` of a catalog row changes with every ALTER.
 *
 * @param {Pool} db - PostgreSQL test database
 * @param {string} name - The schema
 * @returns {Promise<string>} The same text while nothing was altered
 */
const readDefinition = async (db, name) => {
  const { rows } = await db.query(
    `WITH relations AS (
       SELECT oid, relname FROM pg_class WHERE relnamespace = $1::regnamespace
     ), parts AS (
       SELECT concat_ws(' ', 'relation', oid, relname) AS part FROM relations
       UNION ALL
       SELECT concat_ws(' ', 'column', attrelid, attnum, xmin) FROM pg_attribute
         WHERE attrelid IN (SELECT oid FROM relations)
       UNION ALL
       SELECT concat_ws(' ', 'default', oid, xmin) FROM pg_attrdef
         WHERE adrelid IN (SELECT oid FROM relations)
       UNION ALL
       SELECT concat_ws(' ', 'constraint', oid, xmin) FROM pg_constraint
         WHERE connamespace = $1::regnamespace
       UNION ALL
       SELECT concat_ws(' ', 'trigger', oid, xmin) FROM pg_trigger
         WHERE tgrelid IN (SELECT oid FROM relations)
       UNION ALL
       SELECT concat_ws(' ', 'function', oid, xmin) FROM pg_proc
         WHERE pronamespace = $1::regnamespace
     )
     SELECT md5(string_agg(part, ',' ORDER BY part)) AS definition FROM parts`,
    [name]
  );
  return rows[0].definition;
};

/**
 * Lists the tables whose files hold anything, also rows deleted since.
 *
 * @param {Pool} db - PostgreSQL test database
 * @param {string} name - The schema
 * @returns {Promise<string[]>} The tables, qualified
 */
const touchedTables = async (db, name) => {
  const { rows } = await db.query(
    `SELECT format('%I.%I', relnamespace::regnamespace, relname) AS "table"
       FROM pg_class
      WHERE relnamespace = $1::regnamespace AND relkind = 'r'
        AND pg_relation_size(oid) > 0`,
    [name]
  );
  return rows.map(row => row.table);
};

/**
 * Creates and migrates a schema, and notes what the migrations left in it.
 *
 * @param {string} url - PostgreSQL test database
 * @returns {Promise<MigratedSchema>} The schema
 */
const createMigratedSchema = async url => {
  const db = openAdmin(url);
  const name = `vsp_test_${randomBytes(6).toString('hex')}`;
  const scoped = new URL(url);
  scoped.searchParams.set('options', `-c search_path=${name}`);
  await db.query(`CREATE SCHEMA ${name}`);
  try {
    const store = openStore({ driver: 'postgres', url: scoped.href });
    try {
      await migrate(store);
    } finally {
      await store.close();
    }
    const seeds = [];
    const written = await touchedTables(db, name);
    for (const table of written) {
      const { rows } = await db.query(
        `SELECT json_agg(t)::text AS rows FROM ${table} t`
      );
      seeds.push({ table, rows: rows[0].rows ?? '[]' });
    }
    const definition = await readDefinition(db, name);
    return { url: scoped.href, name, definition, seeds };
  } catch (error) {
    await db.query(`DROP SCHEMA ${name} CASCADE`);
    throw error;
  }
};

/**
 * Brings a schema back to what the migrations left, for the next test. One
 * whose definition a test changed is dropped.
 *
 * @param {string} url - PostgreSQL test database
 * @param {MigratedSchema} schema - The schema, with no store open on it
 * @returns {Promise<void>}
 */
const releaseSchema = async (url, schema) => {
  const db = openAdmin(url);
  const definition = await readDefinition(db, schema.name);
  if (definition !== schema.definition) {
    await db.query(`DROP SCHEMA ${schema.name} CASCADE`);
    return;
  }
  const touched = await touchedTables(db, schema.name);
  // New files, so that rows read without an order come as from a new table.
  await db.query(`TRUNCATE ${touched.join(', ')} CASCADE`);
  // Also of the tables that took no row: a refused one has used its number.
  await db.query(
    `SELECT setval(oid::regclass, 1, false) FROM pg_class
      WHERE relnamespace = $1::regnamespace AND relkind = 'S'`,
    [schema.name]
  );
  for (const { table, rows } of schema.seeds) {
    await db.query(
      `INSERT INTO ${table} SELECT * FROM json_populate_recordset(NULL::${table}, $1)`,
      [rows]
    );
  }
  idle.push(schema);
};

/**
 * @param {string} url - PostgreSQL test database
 * @returns {Promise<MigratedSchema>} A migrated schema nothing else uses
 */
const takeSchema = async url => {
  const free = idle.pop();
  if (free) {
    return free;
  }
  const created = await createMigratedSchema(url);
  return created;
};

/**
 * Opens a migrated postgres store in a schema of its own. Tests of one process
 * use the same schemas after one another: the migrations took most of the time.
 *
 * @param {string} url - PostgreSQL test database
 * @returns {Promise<TestStore>} The store, whose schema is emptied on cleanup
 */
const createMigratedStore = async url => {
  const schema = await takeSchema(url);
  const store = openStore({ driver: 'postgres', url: schema.url });
  /** @type {Promise<void> | undefined} */
  let released;
  return disposableStore(store, null, async () => {
    await store.close();
    released ??= releaseSchema(url, schema);
    await released;
  });
};

/**
 * Opens an empty postgres store in a throwaway schema.
 *
 * @param {string} url - PostgreSQL test database
 * @returns {Promise<TestStore>} The store, whose schema is dropped on cleanup
 */
const createEmptyStore = async url => {
  await using resources = new AsyncDisposableStack();
  const schema = await createTestSchema(url);
  resources.use(schema);
  const store = openStore({ driver: 'postgres', url: schema.url });
  resources.defer(() => store.close());

  const cleanup = resources.move();
  return disposableStore(store, null, () => cleanup.disposeAsync());
};

/**
 * Opens a fresh, migrated store: sqlite in a temp dir, or a postgres schema no
 * other store uses.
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

  return (options.migrate ?? true)
    ? createMigratedStore(PG_URL)
    : createEmptyStore(PG_URL);
};
