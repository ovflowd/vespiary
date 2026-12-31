import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { conflict, invalid } from '#core/errors.mjs';

import {
  LONGEST_TURN_MS,
  SQLITE_BUSY_TIMEOUT_MS,
  SQLITE_CONSTRAINT_PRIMARYKEY,
  SQLITE_CONSTRAINT_UNIQUE,
  SQLITE_SYNCHRONOUS,
  STATEMENT_CACHE_SIZE,
} from './constants.mjs';
import { duplicateKey } from './errors.mjs';
import { createFairMutex } from './mutex.mjs';
import { markTransaction } from './open-transactions.mjs';
import { routeQueries } from './query-router.mjs';
import {
  checkSqliteCopy,
  inspectSqliteFiles,
  restrictSqliteFiles,
} from './sqlite-files.mjs';

/** @import { StatementSync } from 'node:sqlite' */
/**
 * @import {
 *   Queryable,
 *   Row,
 *   SqliteSynchronous,
 *   SqlValue,
 *   Store,
 *   StoreFileHealth,
 * } from './types.d.ts'
 */

const IN_MEMORY = ':memory:';

/**
 * Converts booleans, which node:sqlite cannot bind, to 0 and 1.
 *
 * @param {SqlValue[]} params - The statement's parameters
 * @returns {SqlValue[]} Parameters node:sqlite accepts
 */
const toSqliteParams = params =>
  params.map(value => (typeof value === 'boolean' ? Number(value) : value));

/**
 * Runs one statement, reporting a duplicate key as `E_CONFLICT` the way the
 * postgres store does.
 *
 * @template T
 * @param {() => T} statement - Runs the statement
 * @returns {T} What the statement returned
 */
const execute = statement => {
  try {
    return statement();
  } catch (error) {
    const { errcode, message } =
      /** @type {{ errcode?: number, message: string }} */ (error);

    if (
      errcode === SQLITE_CONSTRAINT_UNIQUE ||
      errcode === SQLITE_CONSTRAINT_PRIMARYKEY
    ) {
      throw duplicateKey(
        message.replace(/^UNIQUE constraint failed: /, ''),
        error
      );
    }

    throw error;
  }
};

/**
 * Opens the database file (owner-only) in WAL mode with foreign keys on.
 *
 * @param {string} path - The database file, or `:memory:`
 * @param {SqliteSynchronous} synchronous - Its `synchronous` level
 * @returns {DatabaseSync} The open database
 */
const openDatabase = (path, synchronous) => {
  // Interpolated into a PRAGMA below, so only a known level.
  if (!SQLITE_SYNCHRONOUS.includes(synchronous)) {
    throw invalid(
      `sqlite synchronous must be one of ${SQLITE_SYNCHRONOUS.join(', ')}`
    );
  }

  if (path !== IN_MEMORY) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  }

  const db = new DatabaseSync(path, {
    enableForeignKeyConstraints: true,
    timeout: SQLITE_BUSY_TIMEOUT_MS,
  });

  // SQLite gives the -wal/-shm files the main file's mode, so tighten it
  // before WAL mode creates them, and theirs where a crash left them. By
  // path only: a descriptor of ours on them would drop SQLite's locks.
  if (path !== IN_MEMORY) {
    restrictSqliteFiles(path);
  }

  db.exec('PRAGMA journal_mode = WAL');
  db.exec(`PRAGMA synchronous = ${synchronous}`);
  // The built-in LOWER folds ASCII only, and postgres folds every letter, so
  // a search ignoring case would differ between the stores outside ASCII.
  db.function('lower', { deterministic: true }, text =>
    text === null ? null : String(text).toLowerCase()
  );

  return db;
};

/**
 * Caches prepared statements by SQL text, evicting the least recently used.
 *
 * @param {DatabaseSync} db - The database to prepare on
 * @returns {{ prepare: (sql: string) => StatementSync, clear: () => void }}
 * The cached `prepare` and a way to drop every statement
 */
const createStatementCache = db => {
  /** @type {Map<string, StatementSync>} */
  const statements = new Map();

  return {
    /**
     * Returns the prepared statement for `sql`, preparing it on a miss.
     *
     * @param {string} sql - The statement text
     * @returns {StatementSync} The prepared statement
     */
    prepare: sql => {
      const statement = statements.get(sql) ?? db.prepare(sql);

      statements.delete(sql);

      if (statements.size >= STATEMENT_CACHE_SIZE) {
        const [oldest] = statements.keys();

        statements.delete(/** @type {string} */ (oldest));
      }

      statements.set(sql, statement);

      return statement;
    },

    /**
     * Drops every cached statement.
     *
     * @returns {void}
     */
    clear: () => statements.clear(),
  };
};

/**
 * Query methods that run straight on the database connection.
 *
 * @param {DatabaseSync} db - The database
 * @param {(sql: string) => StatementSync} prepare - The statement cache
 * @returns {Queryable} Methods that bypass transaction routing
 */
const createDirectQueries = (db, prepare) => ({
  /**
   * Reads every row of a query.
   *
   * @param {string} sql - The statement
   * @param {SqlValue[]} [params] - Its parameters
   * @returns {Promise<Row[]>} The rows
   */
  async all(sql, params = []) {
    return /** @type {Row[]} */ (
      execute(() => prepare(sql).all(...toSqliteParams(params)))
    );
  },

  /**
   * Reads the first row of a query.
   *
   * @param {string} sql - The statement
   * @param {SqlValue[]} [params] - Its parameters
   * @returns {Promise<Row | undefined>} The row, if any
   */
  async get(sql, params = []) {
    return /** @type {Row | undefined} */ (
      execute(() => prepare(sql).get(...toSqliteParams(params)))
    );
  },

  /**
   * Runs a statement that returns no rows.
   *
   * @param {string} sql - The statement
   * @param {SqlValue[]} [params] - Its parameters
   * @returns {Promise<{ changes: number }>} How many rows changed
   */
  async run(sql, params = []) {
    const result = execute(() => prepare(sql).run(...toSqliteParams(params)));

    return { changes: Number(result.changes) };
  },

  /**
   * Runs a multi-statement script.
   *
   * @param {string} sql - The script
   * @returns {Promise<void>}
   */
  async exec(sql) {
    db.exec(sql);
  },
});

/**
 * Opens a SQLite store.
 *
 * node:sqlite is synchronous and single-connection, so an async transaction
 * body could interleave with unrelated statements from other requests. A
 * mutex serializes transactions, and AsyncLocalStorage routes statements
 * issued inside a transaction body (even through other services) onto that
 * transaction instead of deadlocking on the mutex.
 *
 * @param {{ path: string, synchronous?: SqliteSynchronous }} options - The
 * database file, or `:memory:`, and its `synchronous` level, FULL by default
 * @returns {Store} The store
 */
export const openSqliteStore = ({ path, synchronous = 'FULL' }) => {
  const db = openDatabase(path, synchronous);
  const cache = createStatementCache(db);
  const direct = createDirectQueries(db, cache.prepare);
  const exclusive = createFairMutex(LONGEST_TURN_MS);
  /** @type {AsyncLocalStorage<Queryable>} */
  const context = new AsyncLocalStorage();
  let closed = false;

  return {
    driver: 'sqlite',

    ...routeQueries(fn => {
      const active = context.getStore();

      return active ? fn(active) : exclusive(() => fn(direct));
    }),

    /**
     * Whether the caller runs inside a transaction.
     *
     * @returns {boolean} True inside `tx`
     */
    inTx: () => context.getStore() !== undefined,

    /**
     * Runs `fn` in a transaction, or inside the one already open.
     *
     * @template T
     * @param {(db: Queryable) => Promise<T>} fn - The transaction body
     * @returns {Promise<T>} What `fn` returned, once committed
     */
    async tx(fn) {
      const active = context.getStore();

      if (active) {
        return fn(active);
      }

      return exclusive(async () => {
        db.exec('BEGIN IMMEDIATE');

        try {
          const result = await markTransaction(() =>
            context.run(direct, () => fn(direct))
          );

          db.exec('COMMIT');

          return result;
        } catch (error) {
          if (db.isTransaction) {
            db.exec('ROLLBACK');
          }

          throw error;
        }
      });
    },

    /**
     * Copies the database into `file`, an empty file or none, through this
     * connection: `VACUUM INTO` writes a consistent snapshot while other
     * statements wait, and the copy is checked before it counts.
     *
     * @param {string} file - Where the copy goes
     * @returns {Promise<void>}
     */
    async backup(file) {
      if (context.getStore()) {
        throw conflict('a backup cannot run inside a transaction');
      }

      await exclusive(async () => {
        db.prepare('VACUUM INTO ?').run(file);
      });

      checkSqliteCopy(file);
    },

    /**
     * Which of the database's files this process holds without SQLite's lock,
     * or has open though they were deleted.
     *
     * @returns {Promise<StoreFileHealth | null>} Null for `:memory:` and
     * where the platform cannot tell
     */
    inspectFiles: async () =>
      path === IN_MEMORY ? null : inspectSqliteFiles(path),

    /**
     * Nothing to shorten: no statement waits for another machine.
     *
     * @returns {void}
     */
    hurry() {},

    /**
     * Closes the database once running statements finish; later calls are
     * no-ops.
     *
     * @returns {Promise<void>}
     */
    async close() {
      if (closed) {
        return;
      }

      closed = true;

      await exclusive(async () => {
        cache.clear();
        db.close();
      });
    },
  };
};
