/**
 * Job directories, worktrees and shared repositories can be written by the
 * agent, which may plant a symlink to a file only the daemon can read
 * (master.key) or a FIFO that blocks the reader forever. The daemon changes
 * them only through these helpers and reads them through the no-follow
 * readers in core/fs.mjs: never through a symlink, never anything but a
 * regular file or directory.
 */
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { openNoFollow } from '#core/fs.mjs';

import {
  OWNER_RW_BITS,
  OWNER_TO_GROUP_SHIFT,
  PERMISSION_BITS,
  SHARED_DIR_BITS,
} from './constants.mjs';

/**
 * This process's uid, or null on a platform without one.
 *
 * @returns {number | null} The uid
 */
const ownUid = () =>
  typeof process.getuid === 'function' ? process.getuid() : null;

/**
 * Changes the mode of a regular file or directory, without following a
 * symlink, when this process owns it.
 *
 * @param {string} path - The file or directory
 * @param {'file' | 'directory'} kind - What `path` must be
 * @param {(mode: number) => number} nextMode - The new mode, from the
 * current one
 * @returns {Promise<'changed' | 'foreign' | 'missing'>} Whether it was
 * changed, owned by someone else, or not `kind`
 */
const chmodOwned = async (path, kind, nextMode) => {
  const opened = await openNoFollow(path, kind);

  if (!opened) {
    return 'missing';
  }

  await using handle = opened.handle;

  const owner = ownUid();

  if (owner !== null && opened.uid !== owner) {
    return 'foreign';
  }

  await handle.chmod(nextMode(opened.mode));

  return 'changed';
};

/**
 * The mode of a shared directory: group rwx and setgid on top of its own.
 *
 * @param {number} mode - The current mode
 * @returns {number} The shared mode
 */
const sharedDirMode = mode => (mode & PERMISSION_BITS) | SHARED_DIR_BITS;

/**
 * The mode of a shared file: the group gets the owner's read/write access.
 *
 * @param {number} mode - The current mode
 * @returns {number} The shared mode
 */
const sharedFileMode = mode =>
  (mode & PERMISSION_BITS) | ((mode & OWNER_RW_BITS) >> OWNER_TO_GROUP_SHIFT);

/**
 * Changes the mode of a file or directory this process owns, without
 * following a symlink.
 *
 * @param {string} path - The file or directory
 * @param {number} mode - The new mode
 * @returns {Promise<boolean>} False when the path is missing, a symlink, or
 * owned by someone else
 */
export const chmodNoFollow = async (path, mode) => {
  let result = await chmodOwned(path, 'directory', () => mode);

  if (result === 'missing') {
    result = await chmodOwned(path, 'file', () => mode);
  }

  return result === 'changed';
};

/**
 * Opens a tree this process created to its group: directories get group rwx
 * and setgid (new entries keep the group), files get the group the same
 * read/write access their owner has. Entries owned by someone else and
 * symlinks are left alone. Only for a tree nobody else could write until
 * now: directories are listed by path.
 *
 * @param {string} root - The top of the tree
 * @returns {Promise<void>}
 */
export const shareTree = async root => {
  const stack = [root];

  for (let dir = stack.pop(); dir !== undefined; dir = stack.pop()) {
    const result = await chmodOwned(dir, 'directory', sharedDirMode);

    if (result === 'missing') {
      continue;
    }

    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);

    for (const entry of entries) {
      const path = join(dir, entry.name);

      if (entry.isDirectory()) {
        stack.push(path);
      } else if (entry.isFile()) {
        await chmodOwned(path, 'file', sharedFileMode);
      }
    }
  }
};
