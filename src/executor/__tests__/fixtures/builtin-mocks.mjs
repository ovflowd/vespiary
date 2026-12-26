import { syncBuiltinESMExports } from 'node:module';
/** @import {TestContext} from 'node:test' */

/** Keep named imports in sync after this test restores built-in methods.
 * @param {TestContext} t - Test that installed the mocks
 */
export const restoreBuiltinsAfter = t => {
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
};
