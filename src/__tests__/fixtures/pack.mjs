import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { execFileAsync } from '#core/process.mjs';

/**
 * Pack this checkout in a fresh test directory. Read the tarball from disk
 * since npm reports either an array or a package-name map in JSON.
 * @param {string} dir - Private destination
 * @returns {Promise<string>} Absolute path to the single package
 */
export async function packCheckout(dir) {
  await execFileAsync(
    'npm',
    ['pack', '--ignore-scripts', '--silent', '--pack-destination', dir],
    {
      cwd: join(import.meta.dirname, '../../..'),
      env: {
        ...process.env,
        npm_config_cache: join(dir, 'cache'),
        npm_config_offline: 'true',
      },
    }
  );
  const files = await readdir(dir);
  const archives = files.filter(name => name.endsWith('.tgz'));
  assert.equal(archives.length, 1, 'Expected one npm package');
  return join(dir, archives[0]);
}
