import assert from 'node:assert/strict';

import { isAccessible } from '#core/fs.mjs';

/** Check what remains accessible after an install, start or cleanup.
 * @param {string} path - File or directory under test
 * @param {boolean} expected - Whether it should be visible
 * @param {string} [message] - Diagnostic for the operation
 */
export const assertAccessible = async (path, expected, message) => {
  const accessible = await isAccessible(path);
  assert.equal(accessible, expected, message);
};
