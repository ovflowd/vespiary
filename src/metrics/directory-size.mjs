import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { MAX_WALK_ENTRIES, STAT_BLOCK_BYTES } from './constants.mjs';

/** @import { Stats } from 'node:fs' */

/**
 * Stats a path without following links.
 *
 * @param {string} path - The path
 * @returns {Promise<Stats | null>} Its stats, or null when it is gone or
 * unreadable
 */
const tryLstat = async path => {
  try {
    return await lstat(path);
  } catch {
    return null;
  }
};

/**
 * The names in a directory, or none when it cannot be read.
 *
 * @param {string} path - The directory
 * @returns {Promise<string[]>} Its entries, none when it is gone or unreadable
 */
const tryReaddir = async path => {
  try {
    return await readdir(path);
  } catch {
    return [];
  }
};

/**
 * Bytes on disk under a directory, like `du -s` (hard links counted once,
 * symlinks not followed). Stops counting after `MAX_WALK_ENTRIES` entries.
 *
 * @param {string} dir - The directory to measure
 * @returns {Promise<number | null>} The bytes used, or null when nothing could
 * be read
 */
export const directorySize = async dir => {
  let total = 0;
  let seen = 0;
  /** @type {Set<string>} */
  const inodes = new Set();
  const stack = [dir];
  while (stack.length > 0 && seen < MAX_WALK_ENTRIES) {
    const current = /** @type {string} */ (stack.pop());
    const info = await tryLstat(current);
    if (!info) {
      continue;
    }

    seen += 1;
    const inode = `${info.dev}:${info.ino}`;
    if (info.nlink > 1 && inodes.has(inode)) {
      continue;
    }

    if (info.nlink > 1) {
      inodes.add(inode);
    }

    total += info.blocks * STAT_BLOCK_BYTES;

    if (!info.isDirectory()) {
      continue;
    }

    const entries = await tryReaddir(current);
    for (const entry of entries) {
      stack.push(join(current, entry));
    }
  }

  return seen === 0 ? null : total;
};
