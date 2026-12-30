/** @import { TestContext } from 'node:test' */

/**
 * Holds calls of a method until as many are waiting, so that each has done
 * what comes before it when the first one goes on.
 *
 * @param {TestContext} t - The test, which restores the method
 * @param {any} target - What has the method
 * @param {string} method - Its name
 * @param {number} [calls] - How many are waited for
 */
export const gather = (t, target, method, calls = 2) => {
  const real = target[method];
  const { promise, resolve } = Promise.withResolvers();
  let waiting = 0;

  t.mock.method(target, method, async (/** @type {unknown[]} */ ...args) => {
    waiting += 1;

    if (waiting === calls) {
      resolve(undefined);
    }

    await promise;
    const result = await real(...args);

    return result;
  });
};
