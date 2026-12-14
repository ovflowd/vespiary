import { AsyncLocalStorage } from "node:async_hooks";

import { Pool, types as pgTypes } from "pg";

import { duplicateKey } from "./errors.js";
import { toPostgresPlaceholders } from "./placeholders.js";

/** @import { Queryable, Store, SqlValue, Row, TxOptions } from './types.js' */

const INT8_OID = 20;
const UNIQUE_VIOLATION = "23505";
const NUMERIC_OID = 1700;

// Timestamps and counters are BIGINT/NUMERIC; pg returns those as strings by default. Every value we store fits a
// double exactly (ms timestamps, token counts, cents), so parse them to numbers per pool instead of globally.
const types = {
  /** @param {number} oid @param {any} [format] */
  getTypeParser(oid, format) {
    if (oid === INT8_OID || oid === NUMERIC_OID) return (/** @type {string} */ value) => Number(value);
    return pgTypes.getTypeParser(oid, format);
  },
};

/** @param {unknown} error */
const isSerializationFailure = (error) => {
  const code = /** @type {{ code?: string }} */ (error)?.code;
  return code === "40001" || code === "40P01";
};

// Postgres text cannot hold U+0000 (22021), and agent output such as stderr may carry one; SQLite keeps it.
/** @param {SqlValue} value */
const storable = (value) => (typeof value === "string" ? value.replaceAll("\0", "") : value);

/**
 * @param {import('pg').Pool | import('pg').PoolClient} client
 * @returns {Queryable}
 */
function queryable(client) {
  /**
   * @param {string} sql
   * @param {SqlValue[]} params
   */
  const query = async (sql, params) => {
    try {
      return await client.query({ text: toPostgresPlaceholders(sql), values: params.map(storable), types });
    } catch (error) {
      const { code, constraint } = /** @type {{ code?: string, constraint?: string }} */ (error);
      if (code === UNIQUE_VIOLATION) throw duplicateKey(constraint ?? "unique key", error);
      throw error;
    }
  };
  return {
    async all(sql, params = []) {
      const result = await query(sql, params);
      return /** @type {Row[]} */ (result.rows);
    },
    async get(sql, params = []) {
      const result = await query(sql, params);
      return /** @type {Row | undefined} */ (result.rows[0]);
    },
    async run(sql, params = []) {
      const result = await query(sql, params);
      return { changes: result.rowCount ?? 0 };
    },
    async exec(sql) {
      await client.query(sql);
    },
  };
}

/**
 * @param {{ url: string, schema?: string, max?: number, log?: import('pino').Logger }} options
 * @returns {Store}
 */
export function openPostgresStore({ url, schema, max = 10, log }) {
  const pool = new Pool({
    connectionString: url,
    max,
    types,
    application_name: "vespiary",
    ...(schema ? { options: `-c search_path=${schema}` } : {}),
  });
  pool.on("error", (error) => {
    log?.warn({ err: error }, "postgres idle client error");
  });
  const direct = queryable(pool);
  /** @type {AsyncLocalStorage<Queryable>} */
  const context = new AsyncLocalStorage();

  /**
   * @template T
   * @param {(db: Queryable) => Promise<T>} fn
   * @param {TxOptions} options
   * @returns {Promise<T>}
   */
  const runTx = async (fn, options) => {
    const retries = options.serializable ? (options.retries ?? 10) : 0;
    for (let attempt = 0; ; attempt++) {
      const client = await pool.connect();
      const handle = queryable(client);
      try {
        await client.query(options.serializable ? "BEGIN ISOLATION LEVEL SERIALIZABLE" : "BEGIN");
        const result = await context.run(handle, () => fn(handle));
        await client.query("COMMIT");
        client.release();
        return result;
      } catch (error) {
        try {
          await client.query("ROLLBACK");
          client.release();
        } catch (rollbackError) {
          client.release(/** @type {Error} */ (rollbackError));
        }
        if (attempt < retries && isSerializationFailure(error)) {
          const base = Math.min(10 * 2 ** attempt, 500);
          const delay = base + Math.floor(Math.random() * base);
          await new Promise((resolve) => {
            setTimeout(resolve, delay);
          });
          continue;
        }
        throw error;
      }
    }
  };

  /** @returns {Queryable} */
  const current = () => context.getStore() ?? direct;

  return {
    driver: "postgres",
    all: (sql, params) => current().all(sql, params),
    get: (sql, params) => current().get(sql, params),
    run: (sql, params) => current().run(sql, params),
    exec: (sql) => current().exec(sql),
    inTx: () => context.getStore() !== undefined,
    tx(fn, options = {}) {
      const active = context.getStore();
      if (active) return fn(active);
      return runTx(fn, options);
    },
    async close() {
      if (pool.ended) return;
      await pool.end();
    },
  };
}
