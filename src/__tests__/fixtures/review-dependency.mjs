import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

import { tarArchive } from './tar.mjs';

/**
 * Write an offline dev dependency. Directory dependencies require npm to
 * create a symlink, which the Node permission fallback forbids.
 *
 * @param {string} root - Project directory
 * @param {'tarball' | 'directory'} [kind] - Dependency format
 */
export const writeReviewDependency = async (root, kind = 'tarball') => {
  const version = '1.0.0';
  const data = JSON.stringify({ name: 'tiny', version });
  const packages = {};
  if (kind === 'directory') {
    await mkdir(join(root, 'tiny'));
    await writeFile(join(root, 'tiny/package.json'), data);
    packages.tiny = { version, dev: true };
    packages['node_modules/tiny'] = { resolved: 'tiny', link: true };
  } else {
    const archive = tarArchive([{ name: 'package/package.json', data }]);
    await writeFile(join(root, 'tiny.tgz'), gzipSync(archive));
    packages['node_modules/tiny'] = {
      version,
      dev: true,
      resolved: 'file:tiny.tgz',
    };
  }
  const tiny = kind === 'directory' ? 'file:tiny' : 'file:tiny.tgz';
  const manifest = { devDependencies: { tiny } };
  await writeFile(join(root, 'package.json'), JSON.stringify(manifest));
  await writeFile(
    join(root, 'package-lock.json'),
    JSON.stringify({
      lockfileVersion: 3,
      packages: { '': manifest, ...packages },
    })
  );
};
