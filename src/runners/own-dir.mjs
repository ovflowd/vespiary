import { lstat, realpath } from 'node:fs/promises';
import { dirname } from 'node:path';

import { invalid } from '#core/errors.mjs';
import { isNotFound } from '#core/file-entry.mjs';

/** @import {Stats} from 'node:fs' */
/**
 * Every directory on the way to one, itself included, from `/` down.
 *
 * @param {string} dir - The directory
 * @returns {string[]} The directories
 */
const wayTo = dir => {
  const parent = dirname(dir);

  return parent === dir ? [dir] : [...wayTo(parent), dir];
};

/**
 * What is at a path, not followed when it is a link, or null.
 *
 * @param {string} path - The path
 * @returns {Promise<Stats | null>} What is there
 */
const entryAt = async path => {
  try {
    const info = await lstat(path);

    return info;
  } catch (error) {
    if (isNotFound(error)) {
      return null;
    }

    throw error;
  }
};

/**
 * Whether others than its owner can put something of theirs in place of
 * what is in a directory. In a sticky one they cannot.
 *
 * @param {{ mode: number, gid: number }} info - The directory
 * @returns {boolean} True when they can
 */
const isShared = ({ mode, gid }) =>
  (mode & (gid === 0 ? 0o002 : 0o022)) !== 0 && (mode & 0o1000) === 0;

/**
 * Refuses a directory that somebody but root can change, or that is reached
 * through one: root would create and write wherever they link it. What is
 * missing is made by root, so the deepest one that exists counts.
 *
 * What is below `/etc` is the system's own: some distributions give polkit's
 * rules to `polkitd`, which decides about root's units anyway.
 *
 * @param {string} dir - The directory root works in
 * @returns {Promise<void>}
 */
export const requireOwnDir = async dir => {
  if (dir.startsWith('/etc/')) {
    return;
  }

  // Whoever owns `/` is root here: in a user namespace, not uid 0.
  const top = await lstat('/');
  const own = new Set([top.uid, process.getuid?.() ?? 0]);

  for (const path of wayTo(dir)) {
    const info = await entryAt(path);

    if (info === null) {
      return;
    }

    if (info.isSymbolicLink() && own.has(info.uid)) {
      const target = await realpath(path);

      await requireOwnDir(target);
    } else if (!own.has(info.uid) || !info.isDirectory() || isShared(info)) {
      throw invalid(
        `${path} can be changed by others than root, so root installs nothing in it: choose a --root below directories only root can change, or correct its owner and mode`
      );
    }
  }
};
