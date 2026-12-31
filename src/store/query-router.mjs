/**
 * @import {
 *   Queryable,
 *   QueryRouter,
 *   Row,
 *   RunResult,
 *   SqlValue,
 * } from './types.d.ts'
 */

/**
 * Builds the query methods of a store from a router that picks the
 * connection, so the transaction-aware routing is written once per driver.
 *
 * @param {QueryRouter} route - Runs a function against the queryable to use.
 * It also gets the statement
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
  all: (sql, params) =>
    route(db => db.all(sql, params), { kind: 'all', sql, params }),

  /**
   * Reads the first row of a query.
   *
   * @param {string} sql - The statement, with `?` placeholders
   * @param {SqlValue[]} [params] - Its parameters
   * @returns {Promise<Row | undefined>} The row, if any
   */
  get: (sql, params) =>
    route(db => db.get(sql, params), { kind: 'get', sql, params }),

  /**
   * Runs a statement that returns no rows.
   *
   * @param {string} sql - The statement, with `?` placeholders
   * @param {SqlValue[]} [params] - Its parameters
   * @returns {Promise<RunResult>} How many rows changed
   */
  run: (sql, params) =>
    route(db => db.run(sql, params), { kind: 'run', sql, params }),

  /**
   * Runs a multi-statement script.
   *
   * @param {string} sql - The script, without parameters
   * @returns {Promise<void>}
   */
  exec: sql => route(db => db.exec(sql), { kind: 'exec', sql }),
});
