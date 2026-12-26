import { constants } from 'node:fs';
import { lstat, readlink, stat } from 'node:fs/promises';
import { resolve } from 'node:path';

import { forbidden } from './errors.mjs';

/** @import { Stats } from 'node:fs' */

/** The most links the kernel follows on the way to a path. */
const MAX_LINKS = 40;

/**
 * Whether this process runs as root.
 *
 * @returns {boolean} True for uid 0
 */
export const isRoot = () => process.getuid?.() === 0;

/**
 * Something met on the way to a path.
 *
 * @typedef {object} Entry
 * @property {string} path - Where it is
 * @property {number} uid - Its owner
 * @property {number} gid - Its group
 * @property {number} mode - Its type and permissions
 */

/**
 * Whether root alone can change an entry, what is in it and what stands in its
 * place there. The mode of a link says nothing.
 *
 * @param {Omit<Entry, 'path'>} entry - The entry
 * @param {boolean} [last] - Whether the way ends here. Before that, a sticky
 * folder is as good as a closed one: others can add to it, but not replace
 * the entry the way goes on to.
 * @returns {boolean} True when it can
 */
export const isRootsAlone = ({ uid, gid, mode }, last = true) => {
  if (uid !== 0) {
    return false;
  }

  const writable = (mode & 0o002) !== 0 || ((mode & 0o020) !== 0 && gid !== 0);
  const link = (mode & constants.S_IFMT) === constants.S_IFLNK;
  const sticky = (mode & 0o1000) !== 0;

  return !writable || link || (sticky && !last);
};

/**
 * The stats of an entry, or null when there is none. Where root may not look,
 * that is an error, never a missing entry.
 *
 * @param {string} path - The entry
 * @returns {Promise<Stats | null>} Its stats
 */
const entryAt = async path => {
  try {
    const info = await lstat(path);

    return info;
  } catch (error) {
    const code = /** @type {NodeJS.ErrnoException} */ (error).code ?? '';

    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return null;
    }

    throw forbidden(`cannot see who owns ${path} (${code})`, error);
  }
};

/**
 * Every folder, link and file met resolving a path, in the kernel's order, up
 * to the last that exists. Whoever owns `/` counts as root: in a user
 * namespace that is how the host's root shows.
 *
 * @param {string} path - An absolute path
 * @returns {Promise<Entry[]>} The entries
 */
export const entriesOf = async path => {
  const top = await stat('/');
  /** @type {Entry[]} */
  const entries = [];
  let done = '/';
  let rest = path.split('/').filter(Boolean);
  let links = 0;

  while (rest.length > 0 && links <= MAX_LINKS) {
    const [part = '', ...others] = rest;
    const next = resolve(done, part);
    const info = await entryAt(next);

    if (!info) {
      break;
    }

    entries.push({
      path: next,
      uid: info.uid === top.uid ? 0 : info.uid,
      gid: info.gid === top.gid ? 0 : info.gid,
      mode: info.mode,
    });
    rest = others;

    if (!info.isSymbolicLink()) {
      done = next;
      continue;
    }

    const target = await readlink(next);

    links += 1;
    rest = [...target.split('/').filter(Boolean), ...others];
    done = target.startsWith('/') ? '/' : done;
  }

  return entries;
};

/**
 * What somebody other than root can change on the way to a path, the last of
 * it. They can put something else there at any moment, also after a check;
 * what is root's alone all the way stays what it is.
 *
 * @param {string} path - An absolute path
 * @returns {Promise<Entry | null>} The entry, or null when all is root's
 */
export const othersOnTheWay = async path => {
  const entries = await entriesOf(path);

  return (
    entries.findLast(
      (entry, index) => !isRootsAlone(entry, index === entries.length - 1)
    ) ?? null
  );
};

/**
 * Who owns what a path leads to, or while it does not exist the folder it
 * would be made in.
 *
 * @param {string} path - An absolute path
 * @returns {Promise<number>} The uid
 */
export const ownerOf = async path => {
  const entries = await entriesOf(path);

  return entries.at(-1)?.uid ?? 0;
};
