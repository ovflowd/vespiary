/**
 * Loaded with `--import` into a child process, and so into its database
 * threads: it looks at them far more often, and makes statements hang or take
 * long, by words in their text or parameters.
 */
import { DatabaseSync } from 'node:sqlite';
import { isMainThread } from 'node:worker_threads';

import { STUCK_CHECK_MS } from '#store/constants.mjs';

/** @import { StatementSync } from 'node:sqlite' */

/** How often the threads are looked at instead. */
export const CHECK_MS = 20;

/**
 * What a `planted slow` statement and a rewrite of the file take: far more than
 * a hanging thread is given.
 */
export const SLOW_MS = 1500;

/** What a `planted brief` statement takes. */
const BRIEF_MS = 50;

/** A statement that never ends, where nothing can stop it. */
const ENDLESS =
  'WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n) SELECT count(*) FROM n';

/**
 * @param {number} [ms] - How long, for good without
 * @returns {void}
 */
const wait = ms => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

let armed = false;

/**
 * Starts the sped-up watch: what a start takes on a slow disk must not count.
 *
 * @returns {void}
 */
export const arm = () => {
  armed = true;
};

if (isMainThread && !process.env.STUCK_REAL_WATCH) {
  const every = globalThis.setInterval;

  /**
   * @param {() => void} run - What is due
   * @param {number} [ms] - How often
   * @returns {NodeJS.Timeout} The timer
   */
  const sooner = (run, ms) =>
    ms === STUCK_CHECK_MS
      ? every(() => armed && run(), CHECK_MS)
      : every(run, ms);

  globalThis.setInterval = /** @type {typeof every} */ (
    /** @type {unknown} */ (sooner)
  );
} else if (!isMainThread) {
  const { prepare, exec } = DatabaseSync.prototype;

  /**
   * Does what the words of a statement ask for, before it runs.
   *
   * @param {DatabaseSync} db - Its connection
   * @param {string} words - Its text and parameters
   * @returns {void}
   */
  const plant = (db, words) => {
    if (words.includes('planted hang')) {
      wait();
    }

    if (words.includes('planted endless')) {
      prepare.call(db, ENDLESS).get();
    }

    if (words.includes('planted slow') || words.startsWith('VACUUM')) {
      wait(SLOW_MS);
    }

    if (words.includes('planted brief')) {
      wait(BRIEF_MS);
    }
  };

  /**
   * @param {string} sql - A script
   * @returns {void}
   */
  DatabaseSync.prototype.exec = function (sql) {
    plant(this, sql);
    exec.call(this, sql);
  };

  /**
   * @param {string} sql - A statement
   * @returns {StatementSync} It, with what is planted
   */
  DatabaseSync.prototype.prepare = function (sql) {
    const statement = prepare.call(this, sql);

    for (const op of /** @type {const} */ (['get', 'all', 'run'])) {
      const real = /** @type {any} */ (statement[op]);

      statement[op] = (/** @type {any[]} */ ...params) => {
        plant(this, `${sql} ${params.join(' ')}`);

        return real.apply(statement, params);
      };
    }

    return statement;
  };
}
