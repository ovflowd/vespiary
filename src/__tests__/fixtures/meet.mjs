import { setTimeout as sleep } from 'node:timers/promises';

/** @import { TestContext } from 'node:test' */
/** @import { Store } from '#store/types.d.ts' */

/** Long enough for the other one to get to its statement, unless it waits. */
const PATIENCE_MS = 400;

/**
 * Lets two transactions cross: each stops after its first statement that fits
 * until the other one has run its own, or clearly will not as it waits for a
 * lock. Two that lock the same rows in opposite order then always end in a
 * deadlock, which PostgreSQL ends after a second. SQLite runs one at a time.
 *
 * @param {TestContext} context - The test, which restores the store
 * @param {Store} store - The store of both
 * @param {[string, unknown?][]} marks - For each a part of the statement, and a
 * value among its parameters
 */
export const meet = (context, store, marks) => {
  const all = Promise.withResolvers();
  const left = new Set(marks);

  /** @param {string} sql @param {unknown[]} params */
  const pause = async (sql, params) => {
    const mark = [...left].find(
      ([part, value]) =>
        sql.includes(part) && (value === undefined || params.includes(value))
    );

    if (!mark || !store.inTx()) {
      return;
    }

    left.delete(mark);

    if (!left.size) {
      all.resolve(undefined);
    }

    await Promise.race([all.promise, sleep(PATIENCE_MS)]);
  };

  for (const method of /** @type {const} */ (['get', 'all', 'run'])) {
    const real = /** @type {any} */ (store[method]);
    context.mock.method(
      store,
      method,
      async (
        /** @type {string} */ sql,
        /** @type {unknown[]} */ params = []
      ) => {
        const result = await real(sql, params);
        await pause(sql, params);

        return result;
      }
    );
  }
};
