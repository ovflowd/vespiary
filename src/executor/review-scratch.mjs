import { hash } from 'node:crypto';
import { chmod, lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { removeTree } from './remove-tree.mjs';

/**
 * @param {string} base - Job scratch path
 * @param {string} attempt - Opaque launch id
 * @returns {string} Private sibling, independent of previous attempts
 */
export const attemptScratch = (base, attempt) =>
  `${base}-${hash('sha256', attempt)}`;

/**
 * Restore owner access top down, skipping links and ordinary files.
 *
 * @param {string} path - Folder nobody else changes meanwhile
 * @returns {Promise<void>}
 */
export const unlock = async path => {
  const stat = await lstat(path);
  if (!stat.isDirectory()) {
    return;
  }
  if ((stat.mode & 0o700) !== 0o700) {
    await chmod(path, (stat.mode & 0o777) | 0o700);
  }
  const entries = await readdir(path, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory()) {
      await unlock(join(path, entry.name));
    }
  }
};

/**
 * Run as the wrapper user. Only sweep siblings before a new launch.
 *
 * @param {string} dir - Job directory
 * @param {string} [attempt] - Limit recovery to the ended attempt
 */
export const clearReviews = async (dir, attempt) => {
  const base = join(dir, 'scratch');
  /** @type {string[]} */
  let names = [];
  if (!attempt) {
    names = await readdir(dir);
  }
  const paths = attempt
    ? [attemptScratch(base, attempt)]
    : names
        .filter(name => /^scratch(?:-[a-f0-9]{64})?$/.test(name))
        .map(name => join(dir, name));
  for (const path of paths) {
    // Staged logins before the potentially large export. A review that was
    // stopped can still have processes that put links where folders were.
    const entries = await readdir(path).catch(() => []);
    for (const name of entries.filter(entry => entry.startsWith('account-'))) {
      // What has to stay is reported below, with everything else.
      await removeTree(join(path, name)).catch(() => {});
    }
    await removeTree(path);
  }
};
