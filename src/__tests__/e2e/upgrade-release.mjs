import { execFileSync } from 'node:child_process';
import { symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { git } from '#test/executor.mjs';
import { ROOT } from '#test/repo.mjs';

/**
 * Extracts a clean copy without changing the developer's worktree or Git
 * metadata. It runs on the checkout's
 * installed dependencies.
 *
 * @param {string} dir - Empty release directory
 * @param {string} tag - Release tag in the local clone
 */
export async function extractRelease(dir, tag) {
  const archive = join(dir, 'release.tar');
  const checkout = process.env.VESPIARY_GATE_REPO ?? ROOT;
  git(checkout, [
    '-c',
    `safe.directory=${checkout}`,
    'archive',
    '--output',
    archive,
    tag,
  ]);
  // Jobs run with a umask of 0007, and a release refuses hooks its group can
  // write.
  execFileSync('sh', ['-c', 'umask 022 && exec tar -xf "$0"', archive], {
    cwd: dir,
    env: { PATH: process.env.PATH },
    timeout: 30000,
  });
  await symlink(join(ROOT, 'node_modules'), join(dir, 'node_modules'), 'dir');
  return pathToFileURL(join(dir, 'src/'));
}
