import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as sleep } from 'node:timers/promises';

import { DatabaseError, types as pgTypes } from 'pg';

import { conflict } from '#core/errors.mjs';

import { copyToSqliteFile } from './backup-copy.mjs';
import {
  PG_INT8_OID,
  PG_LIFT_LIMITS,
  PG_NUMERIC_OID,
  PG_POOL_SIZE,
  PG_RETRY_BASE_MS,
  PG_RETRY_MAX_MS,
  PG_SERIALIZATION_FAILURES,
  PG_TX_RETRIES,
  PG_UNIQUE_VIOLATION,
} from './constants.mjs';
import { CommitUnknown, duplicateKey, StoreAway } from './errors.mjs';
import { markTransaction } from './open-transactions.mjs';
import { toPostgresPlaceholders } from './placeholders.mjs';
import { openPool } from './postgres-pool.mjs';
import { routeQueries } from './query-router.mjs';

/** @import { PoolClient, QueryConfig, QueryResult } from 'pg' */
/**
 * @import {
 *   PostgresPool,
 *   PostgresStoreOptions,
 *   Queryable,
 *   Row,
 *   SqlValue,
 *   Store,
 *   TxOptions,
 * } from './types.d.ts'
 */

// Timestamps and counters are BIGINT/NUMERIC, which pg returns as strings by
// default. Every value we store fits a double exactly (ms timestamps, token
// counts, cents), so parse them to numbers per pool instead of globally.
const types = {
  /**
   * Picks the parser of a column type, reading 64-bit and numeric columns as
   * numbers.
   *
   * @param {number} oid - The column type's OID
   * @param {any} [format] - The wire format
   * @returns {(value: string) => unknown} The parser
   */
  getTypeParser(oid, format) {
    if (oid === PG_INT8_OID || oid === PG_NUMERIC_OID) {
      return Number;
    }

    return pgTypes.getTypeParser(oid, format);
  },
};

/**
 * Drops U+0000 from strings: postgres text cannot hold it (22021), and agent
 * output such as stderr may carry one; SQLite keeps it.
 *
 * @param {SqlValue} value - A statement parameter
 * @returns {SqlValue} The parameter postgres can store
 */
const storable = value =>
  typeof value === 'string' ? value.replaceAll('\0', '') : value;

/**
 * Whether a transaction failed because of a serialization conflict or a
 * deadlock, which a retry resolves.
 *
 * @param {unknown} error - The error the transaction threw
 * @returns {boolean} True when the transaction should be retried
 */
const isSerializationFailure = error =>
  PG_SERIALIZATION_FAILURES.has(
    /** @type {{ code?: string }} */ (error)?.code ?? ''
  );

/**
 * The jittered exponential delay before retry number `attempt`.
 *
 * @param {number} attempt - Retries already made
 * @returns {number} The delay in ms
 */
const retryDelay = attempt => {
  const base = Math.min(PG_RETRY_BASE_MS * 2 ** attempt, PG_RETRY_MAX_MS);

  return base + Math.floor(Math.random() * base);
};

/**
 * Query methods over a pool or a checked-out client, translating `?`
 * placeholders and reporting unique violations as `E_CONFLICT`.
 *
 * @param {(request: QueryConfig) => Promise<QueryResult>} send - Runs one
 * request there
 * @returns {Queryable} The query methods
 */
const createQueries = send => {
  /**
   * Runs one statement with `?` placeholders rewritten for postgres and values
   * made storable.
   *
   * @param {string} sql - The statement, with `?` placeholders
   * @param {SqlValue[]} params - Its parameters
   * @returns {Promise<QueryResult>} The driver's result
   */
  const query = async (sql, params) => {
    try {
      const result = await send({
        text: toPostgresPlaceholders(sql),
        values: params.map(storable),
        types,
      });

      return result;
    } catch (error) {
      const { code, constraint } =
        /** @type {{ code?: string, constraint?: string }} */ (error);

      if (code === PG_UNIQUE_VIOLATION) {
        throw duplicateKey(constraint ?? 'unique key', error);
      }

      throw error;
    }
  };

  return {
    /**
     * Reads every row of a query.
     *
     * @param {string} sql - The statement
     * @param {SqlValue[]} [params] - Its parameters
     * @returns {Promise<Row[]>} The rows
     */
    async all(sql, params = []) {
      const result = await query(sql, params);

      return result.rows;
    },

    /**
     * Reads the first row of a query.
     *
     * @param {string} sql - The statement
     * @param {SqlValue[]} [params] - Its parameters
     * @returns {Promise<Row | undefined>} The row, if any
     */
    async get(sql, params = []) {
      const result = await query(sql, params);

      return result.rows[0];
    },

    /**
     * Runs a statement that returns no rows.
     *
     * @param {string} sql - The statement
     * @param {SqlValue[]} [params] - Its parameters
     * @returns {Promise<{ changes: number }>} How many rows changed
     */
    async run(sql, params = []) {
      const result = await query(sql, params);

      return { changes: result.rowCount ?? 0 };
    },

    /**
     * Runs a multi-statement script.
     *
     * @param {string} sql - The script
     * @returns {Promise<void>}
     */
    async exec(sql) {
      await send({ text: sql });
    },
  };
};

/** What a statement has in it that changes something. */
const WRITES = /\b(?:INSERT INTO|UPDATE|DELETE FROM)\b/i;

/**
 * Runs one statement outside of a transaction, which is saved with it.
 *
 * @param {Pick<PostgresPool, 'connect' | 'send'>} pool - The connections
 * @param {QueryConfig} request - The statement
 * @returns {Promise<QueryResult>} The driver's result
 */
const sendAlone = async ({ connect, send }, request) => {
  const client = await connect();

  try {
    const result = await send(client, request);
    client.release();

    return result;
  } catch (error) {
    client.release(/** @type {Error} */ (error));

    // The server's own answer says that nothing was saved.
    throw error instanceof StoreAway &&
      !(error.cause instanceof DatabaseError) &&
      WRITES.test(request.text)
      ? new CommitUnknown(error)
      : error;
  }
};

/**
 * Rolls back and returns the client to the pool, destroying it when even the
 * rollback fails.
 *
 * @param {PostgresPool['send']} send - Runs a request on a client
 * @param {PoolClient} client - The client of the failed transaction
 * @returns {Promise<void>}
 */
const rollback = async (send, client) => {
  try {
    await send(client, { text: 'ROLLBACK' });
    client.release();
  } catch (error) {
    client.release(/** @type {Error} */ (error));
  }
};

/**
 * The statements that open a transaction, sent as one.
 *
 * @param {TxOptions} options - Isolation, and whether the limits hold
 * @returns {string} The statements
 */
const beginSql = ({ serializable, snapshot, unlimited }) => {
  let begin = snapshot ? 'BEGIN ISOLATION LEVEL REPEATABLE READ' : 'BEGIN';
  if (serializable) {
    begin = 'BEGIN ISOLATION LEVEL SERIALIZABLE';
  }

  return unlimited ? `${begin}; ${PG_LIFT_LIMITS}` : begin;
};

/**
 * Commits, and makes sure of it.
 *
 * @param {PostgresPool['send']} send - Runs a request on a client
 * @param {PoolClient} client - The client of the transaction
 * @param {TxOptions} options - Whether the limits hold
 * @returns {Promise<void>}
 */
const commit = async (send, client, options) => {
  let result;
  try {
    result = await send(client, { text: 'COMMIT' }, options);
  } catch (error) {
    throw error instanceof StoreAway ? new CommitUnknown(error) : error;
  }

  // The answer to a COMMIT after a statement failed, without an error.
  if (result.command !== 'COMMIT') {
    throw new Error(
      'the transaction was rolled back, because a statement in it had failed'
    );
  }
};

/**
 * Runs `fn` in a transaction on its own client, retrying serialization
 * failures of SERIALIZABLE transactions with jittered backoff.
 *
 * @template T
 * @param {Pick<PostgresPool, 'connect' | 'send'> & { context: AsyncLocalStorage<Queryable> }} connection
 * - The pool, and where statements inside `fn` find their transaction
 * @param {(db: Queryable) => Promise<T>} fn - The transaction body
 * @param {TxOptions} options - Isolation, retry budget and limits
 * @returns {Promise<T>} What `fn` returned, once committed
 */
const runTransaction = async ({ connect, send, context }, fn, options) => {
  const retries = options.serializable ? (options.retries ?? PG_TX_RETRIES) : 0;

  for (let attempt = 0; ; attempt++) {
    const client = await connect();
    const db = createQueries(request => send(client, request, options));

    try {
      await send(client, { text: beginSql(options) }, options);

      const result = await markTransaction(() => context.run(db, () => fn(db)));

      await commit(send, client, options);
      client.release();

      return result;
    } catch (error) {
      await rollback(send, client);

      if (attempt >= retries || !isSerializationFailure(error)) {
        throw error;
      }
    }

    await sleep(retryDelay(attempt));
  }
};

/**
 * Opens a postgres store over a connection pool.
 *
 * @param {PostgresStoreOptions} options - Connection URL, schema, pool size,
 * logger and limits
 * @returns {Store} The store
 */
export const openPostgresStore = ({
  url,
  schema,
  max = PG_POOL_SIZE,
  log,
  limits,
}) => {
  const { connect, send, hurry, close } = openPool({
    log,
    limits,
    connectionString: url,
    max,
    types,
    application_name: 'vespiary',
    ...(schema ? { options: `-c search_path=${schema}` } : {}),
  });
  const direct = createQueries(request =>
    sendAlone({ connect, send }, request)
  );
  /** @type {AsyncLocalStorage<Queryable>} */
  const context = new AsyncLocalStorage();

  return {
    driver: 'postgres',

    ...routeQueries(fn => fn(context.getStore() ?? direct)),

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
     * @param {TxOptions} [options] - Isolation, retry budget and limits
     * @returns {Promise<T>} What `fn` returned, once committed
     */
    tx(fn, options = {}) {
      const active = context.getStore();

      if (active) {
        return fn(active);
      }

      return runTransaction({ connect, send, context }, fn, options);
    },

    /**
     * Copies the database into `file` as a SQLite database, read as it is at
     * one moment. It needs none of PostgreSQL's programs.
     *
     * @param {string} file - An empty file, or none
     * @returns {Promise<void>}
     */
    async backup(file) {
      if (context.getStore()) {
        throw conflict('a backup cannot run inside a transaction');
      }

      await copyToSqliteFile(this, file);
    },

    /**
     * Nothing to check: the database server keeps the files.
     *
     * @returns {Promise<null>} Always null
     */
    inspectFiles: async () => null,

    hurry,
    close,
  };
};
