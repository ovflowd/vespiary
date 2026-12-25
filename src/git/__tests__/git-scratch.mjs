import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { sep } from 'node:path';

/**
 * Job namespaces can show the host's scratch ancestors as foreign or writable.
 * Model a root-owned temporary parent while keeping every directory created by
 * the test subject to the real Git jail ownership and mode checks.
 * @param {import('node:test').TestContext} t - Restores the filesystem binding
 */
export async function mockScratchParents(t) {
  const parent = await fs.realpath(tmpdir());
  const { lstat } = fs;
  const mock = t.mock.method(
    fs,
    'lstat',
    async (/** @type {string} */ path) => {
      const info = await lstat(path);
      if (path === parent || parent.startsWith(path + sep)) {
        info.uid = 0;
        info.mode &= ~0o022;
      }
      return info;
    }
  );
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
}
