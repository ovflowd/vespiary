import { mkdir, realpath } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { invalid } from '#core/errors.mjs';
import { openNoFollow } from '#core/file-entry.mjs';
import { lstatOrNull } from '#core/fs.mjs';

import { ACCOUNT_HOME_MODE } from './constants.mjs';

/**
 * Checks ownership on the descriptor before tightening permissions. A hard
 * link would let another path expose the same token or change its mode.
 *
 * @param {string} path - Private path
 * @param {'file'|'directory'} kind - Expected entry
 * @param {boolean} [preserveMode] - Keep daemon home traversal for isolated jobs
 * @returns {Promise<void>}
 */
export const secureEntry = async (path, kind, preserveMode = false) => {
  const opened = await openNoFollow(path, kind);
  if (!opened) {
    throw invalid(`unsafe login ${kind}: ${path}`);
  }
  await using handle = opened.handle;
  const info = await handle.stat();
  if (
    info.uid !== process.geteuid?.() ||
    (kind === 'directory' ? info.mode & 0o022 : info.nlink !== 1)
  ) {
    throw invalid(`unsafe login ${kind}: ${path}`);
  }
  if (!preserveMode) {
    await handle.chmod(kind === 'directory' ? ACCOUNT_HOME_MODE : 0o600);
  }
};

/**
 * Walk from the daemon's home one component at a time. Recursive mkdir
 * would follow a linked accounts directory before we could check it.
 *
 * @param {string} home - Account home
 * @param {string[]} files - Files the CLI may overwrite
 * @returns {Promise<void>}
 */
export const secureLoginHome = async (home, files) => {
  const accounts = dirname(home);
  const root = dirname(accounts);
  const actual = await realpath(root);
  if (actual !== resolve(root)) {
    throw invalid('unsafe login home ancestry');
  }
  await secureEntry(root, 'directory', true);
  for (const dir of [accounts, home]) {
    const existing = await lstatOrNull(dir);
    if (!existing) {
      await mkdir(dir, { mode: ACCOUNT_HOME_MODE }).catch(error => {
        if (error.code !== 'EEXIST') {
          throw error;
        }
      });
    }
    await secureEntry(dir, 'directory');
  }
  for (const name of files) {
    const path = join(home, name);
    const existing = await lstatOrNull(path);
    if (existing) {
      await secureEntry(path, 'file');
    }
  }
};
