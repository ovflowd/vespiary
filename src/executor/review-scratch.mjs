import { hash } from 'node:crypto';
import { chmod, lstat, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { isNotFound } from '#core/fs.mjs';

const STAGED_FILES = new Set([
  'auth.json',
  '.credentials.json',
  'config.json',
  'config.toml',
]);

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
 * @param {string} path - Scratch entry
 * @param {boolean} [root] - Whether this is the attempt directory
 * @returns {Promise<void>}
 */
const unlock = async (path, root = false) => {
  const stat = await lstat(path);
  if (!stat.isDirectory()) {
    return;
  }
  if ((stat.mode & 0o700) !== 0o700) {
    await chmod(path, (stat.mode & 0o777) | 0o700);
  }
  const entries = await readdir(path, { withFileTypes: true });
  // Remove staged secrets before touching the potentially large export.
  if (root) {
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith('account-')) {
        continue;
      }
      const account = join(path, entry.name);
      await chmod(account, 0o700);
      const files = await readdir(account, { withFileTypes: true });
      for (const file of files) {
        if (!file.isDirectory() && STAGED_FILES.has(file.name)) {
          await rm(join(account, file.name), { force: true });
        }
      }
    }
  }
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
    try {
      await unlock(path, true);
    } catch (error) {
      if (!isNotFound(error)) {
        throw error;
      }
    }
    await rm(path, { recursive: true, force: true, maxRetries: 2 });
  }
};
