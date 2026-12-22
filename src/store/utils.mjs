/**
 * @import {
 *   Queryable,
 *   QueryRouter,
 *   Row,
 *   RunResult,
 *   SqlValue,
 * } from './types.d.ts'
 */

/** Kept from the start, so tests that replace timers cannot stall the store. */
const { setImmediate: nextTurn } = globalThis;

/**
 * Builds the query methods of a store from a router that picks the
 * connection, so the transaction-aware routing is written once per driver.
 *
 * @param {QueryRouter} route - Runs a function against the queryable to use
 * @returns {Queryable} Query methods that go through `route`
 */
export const routeQueries = route => ({
  /**
   * Reads every row of a query.
   *
   * @param {string} sql - The statement, with `?` placeholders
   * @param {SqlValue[]} [params] - Its parameters
   * @returns {Promise<Row[]>} The rows
   */
  all: (sql, params) => route(db => db.all(sql, params)),

  /**
   * Reads the first row of a query.
   *
   * @param {string} sql - The statement, with `?` placeholders
   * @param {SqlValue[]} [params] - Its parameters
   * @returns {Promise<Row | undefined>} The row, if any
   */
  get: (sql, params) => route(db => db.get(sql, params)),

  /**
   * Runs a statement that returns no rows.
   *
   * @param {string} sql - The statement, with `?` placeholders
   * @param {SqlValue[]} [params] - Its parameters
   * @returns {Promise<RunResult>} How many rows changed
   */
  run: (sql, params) => route(db => db.run(sql, params)),

  /**
   * Runs a multi-statement script.
   *
   * @param {string} sql - The script, without parameters
   * @returns {Promise<void>}
   */
  exec: sql => route(db => db.exec(sql)),
});

/**
 * Lets the event loop go round between synchronous statements. node:sqlite
 * answers at once, so a loop awaiting one statement after another never
 * leaves the microtask queue, and a long one would hold every request and
 * timer until its end.
 *
 * @param {number} longestMs - How long to go on without a pause
 * @returns {() => Promise<void>} Waits for the next turn when one is due
 */
const createTurns = longestMs => {
  /** @type {number | null} */
  let since = null;

  /** Ends the turn: whatever runs after it starts a new one. */
  const end = () => {
    since = null;
  };

  return async () => {
    if (since !== null && performance.now() - since >= longestMs) {
      await new Promise(resolve => {
        nextTurn(resolve);
      });
    }

    if (since === null) {
      since = performance.now();
      nextTurn(end);
    }
  };
};

/**
 * A promise-chain mutex: each run starts once every earlier one settled.
 *
 * @returns {<T>(fn: () => Promise<T>) => Promise<T>} Runs `fn` exclusively
 */
export const createMutex = () => {
  /** @type {Promise<void>} */
  let tail = Promise.resolve();

  return async fn => {
    const previous = tail;
    /** @type {PromiseWithResolvers<void>} */
    const { promise, resolve } = Promise.withResolvers();

    tail = promise;

    try {
      await previous;

      const result = await fn();

      return result;
    } finally {
      resolve();
    }
  };
};

/**
 * A mutex that also gives way to the event loop between two runs once runs
 * have followed one another for too long.
 *
 * @param {number} longestMs - How long to go on without a pause
 * @returns {<T>(fn: () => Promise<T>) => Promise<T>} Runs `fn` exclusively
 */
export const createFairMutex = longestMs => {
  const exclusive = createMutex();
  const turn = createTurns(longestMs);

  return fn =>
    exclusive(async () => {
      await turn();

      return fn();
    });
};
