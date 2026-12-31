import { Client, DatabaseError, Pool } from 'pg';

import { invalid } from '#core/errors.mjs';

import {
  PG_ANSWER_MS,
  PG_CLOSING_MS,
  PG_CONNECT_MS,
  PG_IDLE_TX_MS,
  PG_KEEPALIVE_MS,
  PG_LOCK_MS,
  PG_NETWORK_ERRORS,
  PG_NO_LIMIT_MS,
  PG_NOT_READY,
  PG_POOL_WAIT_MS,
  PG_SERVER_KEEPALIVE,
  PG_STATEMENT_MS,
} from './constants.mjs';
import { StoreAway } from './errors.mjs';

/** @import { ClientBase, ClientConfig, PoolClient, PoolConfig, QueryConfig, QueryResult } from 'pg' */
/** @import { Logger } from 'pino' */
/** @import { PostgresLimits, PostgresPool, PostgresPoolOptions, TxOptions } from './types.d.ts' */

/**
 * Takes out of a server's error what quotes stored values: DETAIL ("Failing
 * row contains ..."), CONTEXT ("JSON data, line 1: ...") and a function's
 * query. The log prints every field an error has.
 *
 * @template T
 * @param {T} error - Anything thrown
 * @returns {T} The same error
 */
const withoutValues = error => {
  if (error instanceof DatabaseError) {
    error.detail = undefined;
    error.where = undefined;
    error.internalQuery = undefined;
  }

  return error;
};

/** How the driver names a lost connection or a time limit, without a code. */
const LOST = /\btimeout\b|terminated|not queryable/;

/**
 * Whether a database that failed so may answer later without anybody's help:
 * it could not be reached, or says that it is not ready. A mistake in the URL,
 * a refused certificate or password stays the same.
 *
 * @param {any} error - What the driver failed with
 * @returns {boolean} True when trying again makes sense
 */
const mayAnswerLater = error => {
  if (error instanceof DatabaseError) {
    return PG_NOT_READY.has(error.code ?? '');
  }

  const { code, message, syscall } = error;

  return code === undefined
    ? LOST.test(message)
    : PG_NETWORK_ERRORS.has(code) ||
        // A socket that is not there yet, not a missing certificate file.
        (code === 'ENOENT' && syscall === 'connect');
};

/**
 * Sends one request, which fails when no answer comes in time.
 *
 * @param {ClientBase} client - Where it runs
 * @param {QueryConfig} request - The statement
 * @param {number} answerMs - How long to wait for the answer
 * @returns {Promise<QueryResult>} The driver's result
 */
const send = async (client, request, answerMs) => {
  // The driver knows the limit of one request, its types do not.
  const limited = { ...request, query_timeout: answerMs };

  try {
    const result = await client.query(limited);

    return result;
  } catch (error) {
    // Not the server's answer, so none can be trusted to come: what is asked
    // next on this connection would only wait as long again.
    if (client instanceof Client && !(error instanceof DatabaseError)) {
      void client.end();
    }

    throw error;
  }
};

/**
 * @typedef {object} Connections
 * @property {Set<Client>} open - Every connection, also one that is opening
 * @property {Map<number, number>} closed - The server processes of closed ones,
 * with when: a server ends its side a little later
 * @property {boolean} abandoned - Whether new ones are ended before their use
 */

/**
 * Makes a connection of the pool: one that can be lost at any moment without
 * ending the process. For that it listens from the start, since the pool does
 * not while a client is in use, and an `error` event nobody hears ends the
 * process.
 *
 * @param {ClientConfig} config - The pool's options
 * @param {Connections} connections - Where each one is noted
 * @param {Logger | undefined} log - Where a loss is reported
 * @returns {Client} The connection, not yet open
 */
const newClient = (config, connections, log) => {
  let client;
  let problem;

  // The driver reads the URL and the files of certificates again for each
  // connection, at times in an event, where an error would end the process.
  try {
    client = new Client(config);
    // It knows no `ssl=false`, and fails in an event.
    if (typeof client.ssl === 'string') {
      problem = invalid('store.url: use sslmode instead of ssl');
    }
  } catch (error) {
    client = new Client();
    problem = error;
  }

  if (problem) {
    client.connect = /** @type {any} */ (
      (/** @type {(error: unknown) => void} */ callback) =>
        setImmediate(callback, problem)
    );

    return client;
  }

  connections.open.add(client);
  client.once('end', () => {
    connections.open.delete(client);

    const pid = /** @type {any} */ (client).processID;

    if (pid) {
      connections.closed.set(pid, performance.now());
    }
  });
  client.on('error', error => {
    // Not one that was dropped on purpose.
    if (connections.open.has(client)) {
      const err = withoutValues(error);
      log?.warn({ err }, 'lost a postgres connection');
    }
  });

  if (connections.abandoned) {
    setImmediate(() => client.connection.stream.destroy());
  }

  return client;
};

/**
 * What the store's callers get for an error of the driver.
 *
 * @param {unknown} error - The error
 * @returns {unknown} The error to throw
 */
const reported = error =>
  mayAnswerLater(withoutValues(error)) ? new StoreAway(error) : error;

/**
 * Fails everything that waits for the database, and whatever is asked from now
 * on.
 *
 * @param {Connections} connections - The store's
 * @param {Logger | undefined} log - Where it is said, once
 * @returns {void}
 */
const abandon = (connections, log) => {
  connections.abandoned = true;
  log?.warn('the database does not answer in time: stopping without it');

  for (const client of connections.open) {
    client.connection.stream.destroy();
  }
};

/**
 * The server processes of the pool's connections, and of those closed in the
 * last moments.
 *
 * @param {Connections} connections - The store's
 * @returns {number[]} Their ids
 */
const processesOf = connections => {
  for (const [pid, at] of connections.closed) {
    if (performance.now() - at > PG_CLOSING_MS) {
      connections.closed.delete(pid);
    }
  }

  const open = [...connections.open].flatMap(client => {
    const pid = /** @type {any} */ (client).processID;

    return pid ? [pid] : [];
  });

  return [...open, ...connections.closed.keys()];
};

/**
 * What tells a pool's connections from others.
 *
 * @param {Connections} connections - The store's
 * @returns {Pick<PostgresPool, 'processes'>} The method
 */
const connectionIds = connections => ({
  /**
   * The server processes of this pool's connections.
   *
   * @returns {number[]} Their ids
   */
  processes: () => processesOf(connections),
});

/** The limits a store has unless its opener gives others. */
const LIMITS = Object.freeze({
  connectMs: PG_CONNECT_MS,
  idleTxMs: PG_IDLE_TX_MS,
  lockMs: PG_LOCK_MS,
  poolWaitMs: PG_POOL_WAIT_MS,
  statementMs: PG_STATEMENT_MS,
  answerMs: PG_ANSWER_MS,
});

/**
 * Makes the pool, whose connections all have the limits.
 *
 * @param {PoolConfig} options - The driver's options
 * @param {Required<Omit<PostgresLimits, 'answerMs'>>} limits - The limits
 * @param {{ connections: Connections, log: Logger | undefined }} store - Where
 * each connection is noted, and the logger
 * @returns {Pool} The pool
 */
const createPool = (
  options,
  { connectMs, idleTxMs, lockMs, poolWaitMs, statementMs },
  { connections, log }
) => {
  /**
   * What the pool calls with `new`, which gives it the returned client.
   *
   * @param {ClientConfig} config - The pool's options
   * @returns {Client} The connection
   */
  const StoreClient = function (config) {
    const own = { ...config, connectionTimeoutMillis: connectMs };

    return newClient(own, connections, log);
  };
  const pool = new Pool({
    ...options,
    Client: /** @type {any} */ (StoreClient),
    connectionTimeoutMillis: poolWaitMs,
    keepAlive: true,
    keepAliveInitialDelayMillis: PG_KEEPALIVE_MS,
    /**
     * Sets the limits by statement, not in the startup packet: a pooler such
     * as PgBouncer refuses a connection whose packet names them, and
     * `options` in the URL would replace them.
     *
     * @param {ClientBase} client - The new connection
     * @returns {Promise<void>}
     */
    onConnect: async client => {
      const text = `SET statement_timeout = ${statementMs}; SET lock_timeout = ${lockMs}; SET idle_in_transaction_session_timeout = ${idleTxMs}; ${PG_SERVER_KEEPALIVE}`;
      await send(client, { text }, connectMs);
    },
  });

  // The client's own listener has logged it.
  pool.on('error', () => {});

  return pool;
};

/**
 * Opens the connections of a postgres store.
 *
 * @param {PostgresPoolOptions} options - The pool's options, the limits and
 * the logger
 * @returns {PostgresPool} The pool, how to send a request and how to stop
 * waiting for answers
 */
export const openPool = ({ limits: given, log, ...options }) => {
  const limits = { ...LIMITS, ...given };
  /** @type {Connections} */
  const connections = {
    open: new Set(),
    closed: new Map(),
    abandoned: false,
  };
  const pool = createPool(options, limits, { connections, log });
  let answered = false;

  return {
    /**
     * Ends the pool; later calls are no-ops.
     *
     * @returns {Promise<void>}
     */
    async close() {
      if (pool.ended) {
        return;
      }

      await pool.end();
      // The driver leaves one open whose sign-in failed.
      for (const client of connections.open) {
        connections.open.delete(client);
        client.connection.stream.destroy();
      }
    },

    /**
     * Takes a connection. Once the database has answered, its URL was right:
     * an expired certificate or a changed password is put right on its side,
     * and until then it is away like any other.
     *
     * @returns {Promise<PoolClient>} The connection, to be released
     */
    async connect() {
      try {
        const client = await pool.connect();
        answered = true;

        return client;
      } catch (error) {
        throw answered && !pool.ending
          ? new StoreAway(withoutValues(error))
          : reported(error);
      }
    },

    /**
     * Sends one request, with the limit that holds at the moment.
     *
     * @param {ClientBase} client - Where it runs
     * @param {QueryConfig} request - The statement
     * @param {Pick<TxOptions, 'unlimited'>} [options] - Whether its
     * transaction has no limits
     * @returns {Promise<QueryResult>} The driver's result
     */
    async send(client, request, { unlimited } = {}) {
      try {
        const result = await send(
          client,
          request,
          unlimited ? PG_NO_LIMIT_MS : limits.answerMs
        );

        return result;
      } catch (error) {
        throw reported(error);
      }
    },

    ...connectionIds(connections),
    /**
     * Gives the database up after `ms`, whatever still waits for it.
     *
     * @param {number} ms - How long it may still be asked
     * @returns {void}
     */
    hurry(ms) {
      setTimeout(() => {
        if (!pool.ended) {
          abandon(connections, log);
        }
      }, ms).unref();
    },
  };
};
