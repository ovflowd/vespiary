/**
 * The list of checkouts in a shared Git folder. Jobs can change what is in it,
 * so nobody but the daemon may choose what stands in its place.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, rename, stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

import { conflict } from '#core/errors.mjs';
import { lstatOrNull, readTextFile } from '#core/fs.mjs';

import { chmodNoFollow } from './files.mjs';
import { removeTree } from './remove-tree.mjs';

/** @import { JailPlace } from './types.d.ts' */

/** @param {string} commonDir - The shared Git folder */
const listOf = commonDir => join(commonDir, 'worktrees');

/**
 * Whether no job put something else in its place.
 *
 * @param {string} commonDir - The shared Git folder
 * @returns {Promise<boolean>} True also when there is none yet
 */
export const isOwnList = async commonDir => {
  const folder = await stat(commonDir).catch(() => null);
  const info = await lstatOrNull(listOf(commonDir));
  const owners = [0, process.getuid?.(), folder?.uid];

  return !info || (info.isDirectory() && owners.includes(info.uid));
};

/**
 * Makes it if it is missing. Git makes it only with the first checkout, and
 * until then a job could put a link there.
 *
 * @param {string} commonDir - The shared Git folder, where jobs replace nothing
 * @returns {Promise<void>}
 */
export const keepList = async commonDir => {
  try {
    await mkdir(listOf(commonDir));
    await chmodNoFollow(listOf(commonDir), 0o2770);
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'EEXIST') {
      throw error;
    }
  }

  const own = await isOwnList(commonDir);
  if (!own) {
    throw conflict(
      `${listOf(commonDir)} has to be a folder of the repository's owner. A job can have put something else there: remove it`
    );
  }
};

/**
 * Makes sure of it before an empty folder is shown there.
 *
 * @param {JailPlace} place - What a command works on
 * @returns {Promise<void>}
 */
export const guardList = async ({ common, noCheckouts }) => {
  if (common && noCheckouts) {
    await keepList(common);
  }
};

/**
 * Moves away what a job put in its place in a clone.
 *
 * @param {string} commonDir - The clone's Git folder
 * @returns {Promise<void>}
 */
export const moveForeignList = async commonDir => {
  const own = await isOwnList(commonDir);
  if (!own) {
    // Another user's folder cannot leave the one it is in.
    const list = listOf(commonDir);
    await rename(list, `${list}-${randomUUID()}`);
  }
};

/** What says that nothing is at a path. After any other error it can be there. */
const NOTHING = new Set(['ENOENT', 'ENOTDIR']);

/**
 * @param {string} path - Any path
 * @returns {Promise<boolean>} False only if nothing is there for sure
 */
const canBeThere = async path => {
  try {
    await stat(path);

    return true;
  } catch (error) {
    return !NOTHING.has(
      /** @type {NodeJS.ErrnoException} */ (error).code ?? ''
    );
  }
};

/**
 * Whether an entry in the list names no checkout that is there.
 *
 * @param {string} entry - The entry's folder
 * @returns {Promise<boolean>} False also for one that is locked
 */
const isGone = async entry => {
  const locked = await canBeThere(join(entry, 'locked'));
  if (locked) {
    return false;
  }

  const text = await readTextFile(join(entry, 'gitdir'), { maxBytes: 65_536 });
  const file = text?.trimEnd();
  if (!file) {
    return true;
  }

  // Not `resolve`: `..` counts from the folder itself, which is open here.
  const found = await canBeThere(isAbsolute(file) ? file : `${entry}/${file}`);

  return !found;
};

/**
 * Deletes an entry of the list if its checkout is gone. Jobs can exchange names
 * there at any time, so only the folder that was looked at is emptied.
 *
 * @param {string} entry - The entry
 * @returns {Promise<void>}
 */
export const dropGone = entry => removeTree(entry, { mayGo: isGone });
