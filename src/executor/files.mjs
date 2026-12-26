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

import { conflict } from '#core/errors.mjs';
import { openNoFollow } from '#core/file-entry.mjs';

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
const ownUid = () => process.getuid?.() ?? null;

/** What open says for something that this process may not open.
 * @type {Set<string | undefined>} */
const DENIED = new Set(['EACCES', 'EPERM']);

/**
 * Changes the mode of a regular file or directory, without following a
 * symlink, when this process owns it.
 *
 * @param {string} path - The file or directory
 * @param {'file' | 'directory'} kind - What `path` must be
 * @param {(mode: number) => number} nextMode - The new mode, from the
 * current one
 * @returns {Promise<'changed' | 'foreign' | 'missing'>} Whether it has the
 * mode now, is owned by someone else or a socket, or is not `kind`
 */
const chmodOwned = async (path, kind, nextMode) => {
  let opened;
  try {
    opened = await openNoFollow(path, kind);
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENXIO') {
      return 'foreign';
    }
    throw error;
  }

  if (!opened) {
    return 'missing';
  }

  await using handle = opened.handle;

  const owner = ownUid();

  if (owner !== null && opened.uid !== owner) {
    return 'foreign';
  }

  const mode = nextMode(opened.mode);
  if (mode !== (opened.mode & PERMISSION_BITS)) {
    await handle.chmod(mode);
  }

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
 * @param {number | ((mode: number) => number)} mode - The new mode, or what
 * makes it from the current one
 * @returns {Promise<boolean>} False when the path is missing, a symlink, or
 * owned by someone else
 */
export const chmodNoFollow = async (path, mode) => {
  const nextMode = typeof mode === 'number' ? () => mode : mode;
  let result = await chmodOwned(path, 'directory', nextMode);

  if (result === 'missing') {
    result = await chmodOwned(path, 'file', nextMode);
  }

  return result === 'changed';
};

/**
 * Sets the mode of a folder the daemon just made where jobs can write: one of
 * them may have been quicker.
 *
 * @param {string} path - The folder
 * @param {number} mode - Its mode
 * @returns {Promise<void>}
 * @throws {VespiaryError} E_CONFLICT when it is a link or somebody else's
 */
export const claimFolder = async (path, mode) => {
  const owned = await chmodNoFollow(path, mode);
  if (!owned) {
    throw conflict(`${path} is not a directory of the daemon's`);
  }
};

/**
 * Like `chmodNoFollow`, where something this process may not open is left alone
 * or refused by the caller.
 *
 * @param {string} path - The file or directory
 * @param {number | ((mode: number) => number)} mode - As for `chmodNoFollow`
 * @returns {Promise<boolean>} False also when it cannot be opened
 */
export const chmodIfAllowed = async (path, mode) => {
  try {
    const changed = await chmodNoFollow(path, mode);

    return changed;
  } catch (error) {
    if (DENIED.has(/** @type {NodeJS.ErrnoException} */ (error).code)) {
      return false;
    }
    throw error;
  }
};

/**
 * Gives a file's group the read and write access its owner has. A symlink or
 * someone else's file is left alone.
 *
 * @param {string} path - The file
 * @returns {Promise<void>}
 */
export const shareFile = async path => {
  await chmodOwned(path, 'file', sharedFileMode);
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
        await shareFile(path);
      }
    }
  }
};

/**
 * Like `shareTree`, for a file or a tree that another user's process may
 * already be in. A directory stays closed until everything in it is shared, so
 * nobody can put a link in the place of what is handled. Someone else's
 * directory is not entered, and what cannot be opened is left alone.
 *
 * @param {string} path - The file, or the top of the tree
 * @returns {Promise<void>}
 */
export const shareClosed = async path => {
  let shared = 0;
  let result;
  try {
    result = await chmodOwned(path, 'directory', mode => {
      shared = sharedDirMode(mode);
      return 0o700;
    });
  } catch (error) {
    if (DENIED.has(/** @type {NodeJS.ErrnoException} */ (error).code)) {
      return;
    }
    throw error;
  }

  if (result === 'missing') {
    await shareFile(path);
  }

  if (result !== 'changed') {
    return;
  }

  const names = await readdir(path);
  for (const name of names) {
    await shareClosed(join(path, name));
  }

  await chmodNoFollow(path, shared);
};
