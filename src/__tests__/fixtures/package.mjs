import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { execFileAsync } from '#core/process.mjs';

/** Pack this checkout once in a fresh fixture directory. npm versions
 * disagree about the shape of the JSON report, so check the output itself.
 * @param {string} dir - Private directory
 * @returns {Promise<string>} Path of the only tarball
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
  const files = await readdir(dir, { withFileTypes: true });
  const tarballs = files.filter(
    file => file.isFile() && file.name.endsWith('.tgz')
  );
  assert.equal(tarballs.length, 1);
  return join(dir, tarballs[0].name);
}
