import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as sleep } from 'node:timers/promises';

/** @import { TestContext } from 'node:test' */
/** @import { Store } from '#store/types.d.ts' */

/** SQLite runs one transaction at a time, so `act` may have to wait. */
const PATIENCE_MS = 700;

/**
 * Lets something else happen right after the first statement that fits, before
 * whoever ran it goes on: what a slow store or a busy thread does by chance.
 * `act` runs as another request does, outside of the caller's transaction.
 *
 * @param {TestContext} context - The test, which restores the store
 * @param {Store} store - The store of both
 * @param {(sql: string, params: unknown[]) => boolean} fits - Which statement
 * @param {() => Promise<unknown>} act - What happens meanwhile
 * @returns {Promise<PromiseSettledResult<unknown>>} How `act` ended
 */
export const holdAfter = (context, store, fits, act) => {
  const outside = AsyncLocalStorage.snapshot();
  /** @type {PromiseWithResolvers<PromiseSettledResult<unknown>>} */
  const ended = Promise.withResolvers();
  let used = false;

  const once = async () => {
    const [result] = await Promise.allSettled([outside(act)]);
    ended.resolve(result);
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
        const answer = await real(sql, params);

        if (!used && fits(sql, params)) {
          used = true;
          await Promise.race([once(), sleep(PATIENCE_MS)]);
        }

        return answer;
      }
    );
  }

  return ended.promise;
};
