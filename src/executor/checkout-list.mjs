/**
 * The list of checkouts in a shared Git folder. Jobs can change what is in it,
 * so nobody but the daemon may choose what stands in its place.
 */
import { randomUUID } from 'node:crypto';
import {
  lchown,
  mkdir,
  readdir,
  realpath,
  rename,
  stat,
} from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';

import { pinChild } from '#cluster/files/directory.mjs';
import { conflict } from '#core/errors.mjs';
import { isNotFound } from '#core/file-entry.mjs';
import { lstatOrNull, readTextFile } from '#core/fs.mjs';

import { OWN_GIT } from './constants.mjs';
import { chmodNoFollow } from './files.mjs';
import { removeTree } from './remove-tree.mjs';

/** @import { JailPlace } from './types.d.ts' */

/**
 * @param {string} commonDir - The shared Git folder
 * @returns {string} The directory where Git records linked worktrees.
 */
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
      `${listOf(commonDir)} has to be a folder of the repository's owner. A job can have put something else there. While no job runs, the owner must remove it, after a look (${OWN_GIT})`
    );
  }
};

/**
 * Makes sure of it before another folder is shown there.
 *
 * @param {JailPlace} place - What a command works on
 * @returns {Promise<void>}
 */
export const guardList = async ({ common, noCheckouts, list }) => {
  if (common && (noCheckouts || list)) {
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

/**
 * The folder that git makes the entry of a new checkout in, on the same disk as
 * the list. Jobs can write in the list, so nothing is made, opened or changed
 * there by its name.
 *
 * @param {string} commonDir - The shared Git folder
 * @param {string} name - The checkout
 * @returns {Promise<string>} In the shared Git folder, which is closed to jobs
 * or keeps what is not theirs. Beside a clone's it would lie among the files of
 * a snapshot
 */
const newFolder = async (commonDir, name) => {
  // It can be a link of the owner. One that is gone has nothing in it.
  const real = await realpath(commonDir).catch(() => commonDir);

  return join(real, `new-${name}`);
};

/**
 * Deletes that folder, with the entry if it is still in there.
 *
 * @param {string} commonDir - The shared Git folder
 * @param {string} name - The checkout
 * @returns {Promise<void>}
 */
export const dropNew = async (commonDir, name) => {
  const folder = await newFolder(commonDir, name);
  await removeTree(folder);
};

/** What the system says where this process may not make a folder. */
const DENIED = new Set(['EACCES', 'EPERM', 'EROFS']);

/** What it says when something has the name already. */
const TAKEN = new Set(['EEXIST', 'ENOTDIR', 'ENOTEMPTY']);

/**
 * Says so in place of the system.
 *
 * @param {string} path - The name
 * @param {unknown} error - What the system said
 * @returns {unknown} E_CONFLICT for a name that is taken, or for a list that
 * nothing can be moved into. Else the same error
 */
const inTheWay = (path, error) => {
  const { code = '' } = /** @type {NodeJS.ErrnoException} */ (error);
  if (TAKEN.has(code)) {
    return conflict(
      `${path} is in the way of a new checkout. A job put it there just now: retry the job`,
      undefined,
      error
    );
  }
  return code === 'EXDEV'
    ? conflict(
        `${dirname(path)} is a mount of its own, so no new checkout can be moved into it: unmount it`,
        undefined,
        error
      )
    : error;
};

/**
 * Frees a name in the list. Jobs can rename entries there, also those of the
 * owner's own checkouts. So what has the name stays in the list, under another one.
 *
 * @param {string} place - The name
 * @returns {Promise<void>}
 */
const moveAside = async place => {
  try {
    await rename(place, `${place}-${randomUUID()}`);
  } catch (error) {
    if (!isNotFound(error)) {
      throw error;
    }
  }
};

/**
 * Makes the folder for a new entry, which takes the group of the list, as if git
 * had made it there.
 *
 * @param {string} commonDir - The shared Git folder
 * @param {string} name - The checkout
 * @returns {Promise<string | null>} The folder. Null for a repository of
 * another user where the daemon can change no more than jobs can
 */
export const makeNew = async (commonDir, name) => {
  // Git makes the branch, and a second start of a fix refuses one that is there.
  await moveAside(join(listOf(commonDir), name));

  const folder = await newFolder(commonDir, name);
  await removeTree(folder);
  try {
    await mkdir(folder, { mode: 0o700 });
  } catch (error) {
    if (DENIED.has(/** @type {NodeJS.ErrnoException} */ (error).code ?? '')) {
      return null;
    }
    throw inTheWay(folder, error);
  }

  const { gid, mode } = await stat(listOf(commonDir));
  await lchown(folder, -1, gid).catch(() => {});
  await chmodNoFollow(folder, 0o700 | (mode & 0o2000));

  return folder;
};

/**
 * Moves the finished entry of a new checkout into the list, in one step.
 *
 * @param {string} commonDir - The shared Git folder
 * @param {string} entry - The entry, where only the daemon gets in
 * @returns {Promise<void>}
 * @throws {VespiaryError} E_CONFLICT when something of a job has the name
 */
export const moveEntry = async (commonDir, entry) => {
  const place = join(listOf(commonDir), basename(entry));
  try {
    await rename(entry, place);
  } catch (error) {
    throw inTheWay(place, error);
  }
};

/** Where Git keeps the branch of a rebase or bisect. HEAD names none then. */
const UNDER_WAY = [
  'rebase-merge/head-name',
  'rebase-apply/head-name',
  'BISECT_START',
];

/**
 * Reads files of an entry through its open folders, so no link of a job leads
 * elsewhere.
 *
 * @param {string} entry - The entry
 * @param {string[]} files - Their paths in it
 * @returns {Promise<(string | undefined)[]>} Each text, undefined for none
 */
const readInside = async (entry, files) => {
  await using stack = new AsyncDisposableStack();
  const texts = [];
  for (const file of files) {
    try {
      let folder = await pinChild(stack, entry);
      if (file.includes('/')) {
        folder = await pinChild(stack, join(folder, dirname(file)));
      }
      const path = join(folder, basename(file));
      const text = await readTextFile(path, { maxBytes: 65_536 });
      texts.push(text?.trim());
    } catch {
      texts.push(undefined);
    }
  }

  return texts;
};

/**
 * The checkout that rebases or bisects a branch.
 *
 * @param {string} commonDir - The shared Git folder
 * @param {string} branch - The branch
 * @returns {Promise<string | null>} Its folder, or null for none
 */
export const checkoutAtWork = async (commonDir, branch) => {
  const list = listOf(commonDir);
  const names = await readdir(list);
  for (const name of names) {
    const [gitFile = name, ...states] = await readInside(join(list, name), [
      'gitdir',
      ...UNDER_WAY,
    ]);
    const branches = states.map(text => text?.replace(/^refs\/heads\//, ''));
    if (branches.includes(branch)) {
      return dirname(gitFile);
    }
  }

  return null;
};
