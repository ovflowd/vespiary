import { AsyncLocalStorage } from "node:async_hooks";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { duplicateKey } from "./errors.js";

/** @import { Queryable, Store, SqlValue, Row } from './types.js' */

const STATEMENT_CACHE_SIZE = 200;
const SQLITE_CONSTRAINT_UNIQUE = 2067;
const SQLITE_CONSTRAINT_PRIMARYKEY = 1555;

/** @param {SqlValue[]} params */
const bind = (params) => params.map((value) => (typeof value === "boolean" ? Number(value) : value));

/**
 * Runs one statement, reporting a duplicate key as E_CONFLICT the way the postgres store does.
 * @template T
 * @param {() => T} fn
 */
function execute(fn) {
  try {
    return fn();
  } catch (error) {
    const { errcode, message } = /** @type {{ errcode?: number, message: string }} */ (error);
    if (errcode === SQLITE_CONSTRAINT_UNIQUE || errcode === SQLITE_CONSTRAINT_PRIMARYKEY) {
      throw duplicateKey(message.replace(/^UNIQUE constraint failed: /, ""), error);
    }
    throw error;
  }
}

/**
 * node:sqlite is synchronous and single-connection, so an async transaction body could interleave with unrelated
 * statements from other requests. A promise-chain mutex serializes transactions, and AsyncLocalStorage routes
 * statements issued inside a transaction body (even through other services) onto that transaction instead of
 * deadlocking on the mutex.
 * @param {{ path: string }} options
 * @returns {Store}
 */
export function openSqliteStore({ path }) {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path, { enableForeignKeyConstraints: true, timeout: 5000 });
  // SQLite gives the -wal/-shm files the main file's mode, so tighten it before WAL mode creates them.
  if (path !== ":memory:") chmodSync(path, 0o600);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = FULL");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA busy_timeout = 5000");

  /** @type {Map<string, import('node:sqlite').StatementSync>} */
  const statements = new Map();
  /** @param {string} sql */
  const prepare = (sql) => {
    let statement = statements.get(sql);
    if (statement) {
      statements.delete(sql);
    } else {
      statement = db.prepare(sql);
      if (statements.size >= STATEMENT_CACHE_SIZE) {
        const oldest = statements.keys().next().value;
        if (oldest !== undefined) statements.delete(oldest);
      }
    }
    statements.set(sql, statement);
    return statement;
  };

  /** @type {Queryable} */
  const direct = {
    async all(sql, params = []) {
      return /** @type {Row[]} */ (execute(() => prepare(sql).all(...bind(params))));
    },
    async get(sql, params = []) {
      return /** @type {Row | undefined} */ (execute(() => prepare(sql).get(...bind(params))));
    },
    async run(sql, params = []) {
      const result = execute(() => prepare(sql).run(...bind(params)));
      return { changes: Number(result.changes) };
    },
    async exec(sql) {
      db.exec(sql);
    },
  };

  /** @type {AsyncLocalStorage<Queryable>} */
  const context = new AsyncLocalStorage();
  /** @type {Promise<unknown>} */
  let lock = Promise.resolve();
  let closed = false;

  /**
   * @template T
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  const exclusive = (fn) => {
    const previous = lock;
    const { promise, resolve } = Promise.withResolvers();
    lock = promise;
    return previous.then(fn).finally(() => resolve(undefined));
  };

  /**
   * @template T
   * @param {(db: Queryable) => Promise<T>} fn
   */
  const outside = (fn) =>
    context.getStore() ? fn(/** @type {Queryable} */ (context.getStore())) : exclusive(() => fn(direct));

  return {
    driver: "sqlite",
    all: (sql, params) => outside((q) => q.all(sql, params)),
    get: (sql, params) => outside((q) => q.get(sql, params)),
    run: (sql, params) => outside((q) => q.run(sql, params)),
    exec: (sql) => outside((q) => q.exec(sql)),
    inTx: () => context.getStore() !== undefined,
    async tx(fn) {
      const active = context.getStore();
      if (active) return fn(active);
      return exclusive(async () => {
        db.exec("BEGIN IMMEDIATE");
        try {
          const result = await context.run(direct, () => fn(direct));
          db.exec("COMMIT");
          return result;
        } catch (error) {
          if (db.isTransaction) db.exec("ROLLBACK");
          throw error;
        }
      });
    },
    async close() {
      if (closed) return;
      closed = true;
      await exclusive(async () => {
        statements.clear();
        db.close();
      });
    },
  };
}
