import { mkdir, realpath } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { TEXT_FILE_MAX_BYTES } from '#core/constants.mjs';
import { invalid } from '#core/errors.mjs';
import { lstatOrNull, openNoFollow } from '#core/fs.mjs';

import { ACCOUNT_HOME_MODE } from './constants.mjs';

/**
 * @param {import('node:fs/promises').FileHandle} handle - Open login entry
 * @param {string} path - Private path
 * @param {'file'|'directory'} kind - Expected entry
 */
const checkEntry = async (handle, path, kind) => {
  const info = await handle.stat({ bigint: true });
  if (
    info.uid !== BigInt(process.geteuid?.() ?? -1) ||
    (kind === 'directory' ? info.mode & 0o022n : info.nlink !== 1n)
  ) {
    throw invalid(`unsafe login ${kind}: ${path}`);
  }
  return info;
};

/**
 * Read the checked descriptor so a replacement cannot bypass validation.
 * @param {string} home - Private CLI directory
 * @param {string} file - Provider login filename
 */
export const readLogin = async (home, file) => {
  const actual = await realpath(home);
  if (actual !== resolve(home)) {
    throw invalid('unsafe login home ancestry');
  }
  for (const directory of [dirname(dirname(home)), dirname(home), home]) {
    await secureEntry(directory, 'directory', true);
  }
  const path = join(home, file);
  const opened = await openNoFollow(path, 'file');
  if (!opened) {
    throw invalid('missing login');
  }
  await using handle = opened.handle;
  const info = await checkEntry(handle, path, 'file');
  if (info.size > TEXT_FILE_MAX_BYTES) {
    throw invalid('oversized login');
  }
  const bytes = Buffer.alloc(Number(info.size));
  await handle.read(bytes, 0, bytes.length, 0);
  return { text: bytes.toString(), version: `${info.ino}:${info.mtimeNs}` };
};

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
  await checkEntry(handle, path, kind);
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
