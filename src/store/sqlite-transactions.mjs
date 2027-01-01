import { AsyncLocalStorage } from 'node:async_hooks';

import { unavailable, VespiaryError } from '#core/errors.mjs';

import { LONGEST_TRANSACTION_MS } from './constants.mjs';
import { markTransaction } from './open-transactions.mjs';
import { routeQueries } from './query-router.mjs';
import { onlyReads } from './sql.mjs';
import { createThreadQueries } from './sqlite-thread.mjs';

/** @import { CacheTransaction, Queryable, ReadCache, SqliteThread, TxOptions } from './types.d.ts' */

/** Kept from the start, so tests that replace timers cannot end a transaction. */
const { clearTimeout, setTimeout } = globalThis;

/**
 * @typedef {object} Transaction
 * @property {Queryable} queries - Its statements, refused once it ended
 * @property {(why: Error) => void} end - Ends it for whoever still holds it
 */

/**
 * The statements of one transaction. A promise its body left running still
 * finds them by its context, and would write into the transaction of somebody
 * else, or lose its write with that one.
 *
 * @param {SqliteThread} writer - The writing thread
 * @param {boolean} long - Whether its statements may take as long as they take
 * @param {CacheTransaction | undefined} changes - Where its writes are noted
 * for the read cache
 * @returns {Transaction} The transaction
 */
const createTransaction = (writer, long, changes) => {
  const inside = createThreadQueries(question =>
    writer.ask({ ...question, inTransaction: true, long })
  );
  /** @type {Error | null} */
  let ended = null;

  return {
    queries: routeQueries(async (run, statement) => {
      if (ended) {
        throw ended;
      }

      if (!onlyReads(statement)) {
        changes?.note(statement);
      }

      return run(inside);
    }),

    /**
     * Refuses every later statement.
     *
     * @param {Error} why - What to tell it
     * @returns {void}
     */
    end(why) {
      ended ??= why;
    },
  };
};

/**
 * Waits for a transaction's body, but not longer than `limitMs`: every write
 * of the daemon waits for it. What the body still does later is refused.
 *
 * @template T
 * @param {() => Promise<T>} body - Runs the body
 * @param {number} limitMs - The limit, 0 for none
 * @returns {Promise<T>} What the body returned
 */
const withinLimit = async (body, limitMs) => {
  if (!limitMs) {
    return body();
  }

  /** @type {PromiseWithResolvers<never>} */
  const { promise, reject } = Promise.withResolvers();
  const timer = setTimeout(
    () =>
      reject(
        unavailable(
          `a change took longer than ${limitMs / 1000} s and was undone: try again`
        )
      ),
    limitMs
  );

  try {
    const result = await Promise.race([body(), promise]);

    return result;
  } finally {
    clearTimeout(timer);
  }
};

/**
 * The transactions of a store, one at a time. AsyncLocalStorage routes the
 * statements issued inside a body, even through other services, onto its
 * transaction instead of deadlocking on the line.
 *
 * @param {SqliteThread} writer - The writing thread
 * @param {<T>(fn: () => Promise<T>) => Promise<T>} exclusive - The line every
 * statement of the writer waits in
 * @param {ReadCache} [cache] - The read cache, which hears of each commit
 * @returns {{ current: () => Queryable | undefined,
 * tx: <T>(fn: (db: Queryable) => Promise<T>, options?: TxOptions) => Promise<T> }}
 * The statements of the transaction the caller is in, and a way to run one
 */
export const createTransactions = (writer, exclusive, cache) => {
  /** @type {AsyncLocalStorage<Transaction>} */
  const context = new AsyncLocalStorage();

  /**
   * Runs one transaction, with the line for itself.
   *
   * @template T
   * @param {(db: Queryable) => Promise<T>} fn - The transaction body
   * @param {number} limitMs - How long it may take, 0 for no limit
   * @returns {Promise<T>} What `fn` returned, once committed
   */
  const run = async (fn, limitMs) => {
    // A migration, which has no limit, may take as long as it takes.
    const long = !limitMs;

    await writer.ask({ op: 'exec', sql: 'BEGIN IMMEDIATE' });

    const changes = cache?.transaction();
    const transaction = createTransaction(writer, long, changes);
    const { queries } = transaction;

    try {
      const result = await markTransaction(() =>
        withinLimit(() => context.run(transaction, () => fn(queries)), limitMs)
      );

      transaction.end(
        new VespiaryError(
          'E_INTERNAL',
          'this transaction ended before the statement came'
        )
      );
      const committed = changes?.committing();

      try {
        await writer.ask({
          op: 'exec',
          sql: 'COMMIT',
          inTransaction: true,
          long,
        });
      } finally {
        committed?.();
      }

      return result;
    } catch (error) {
      changes?.undone();
      transaction.end(/** @type {Error} */ (error));
      await writer.ask({ op: 'rollback', long });

      throw error;
    }
  };

  /**
   * The statements of the transaction the caller is in.
   *
   * @returns {Queryable | undefined} Undefined outside
   */
  const current = () => context.getStore()?.queries;

  return {
    current,

    /**
     * Runs `fn` in a transaction, or inside the one already open.
     *
     * @template T
     * @param {(db: Queryable) => Promise<T>} fn - The transaction body
     * @param {TxOptions} [options] - How long it may take
     * @returns {Promise<T>} What `fn` returned, once committed
     */
    async tx(fn, { unlimited, limitMs = LONGEST_TRANSACTION_MS } = {}) {
      const active = current();

      return active
        ? fn(active)
        : exclusive(() => run(fn, unlimited ? 0 : limitMs));
    },
  };
};
