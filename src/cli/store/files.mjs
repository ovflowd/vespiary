/**
 * Puts databases in place so that a stop at any point, kill -9 included,
 * leaves a database or a note at the path in use, never nothing: a daemon
 * that finds nothing makes an empty one.
 */
import {
  chmod,
  constants,
  copyFile,
  link,
  open,
  rename,
  rm,
} from 'node:fs/promises';
import { dirname } from 'node:path';

import { syncDir } from '#core/atomic-write.mjs';
import { pathExistsSync } from '#core/file-entry.mjs';
import { sqliteFiles } from '#store/sqlite-files.mjs';

/** What SQLite applies to the database whose name it has. */
const SIDECARS = ['-wal', '-shm', '-journal'];

/** What a file system that has no hard links answers to one. */
const NO_LINKS = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV']);

/**
 * A time that sorts and fits in a file name.
 *
 * @returns {string} Such as `20261231T140501Z`
 */
const fileStamp = () => new Date().toISOString().replaceAll(/[-:]|\.\d+/g, '');

/**
 * A name for a copy that nothing has yet: a copy never replaces another.
 *
 * @param {(stamp: string) => string} name - The path for a time stamp
 * @returns {string} The path
 */
export const freeName = name => {
  const stamp = fileStamp();
  let path = name(stamp);

  for (let n = 2; pathExistsSync(path); n += 1) {
    path = name(`${stamp}-${n}`);
  }

  return path;
};

/**
 * Gives the database at a path a second name, and leaves it there: the caller
 * then renames something over it. What SQLite holds beside it goes with the
 * new name, so none of it is applied to what comes next.
 *
 * @param {string} path - The database
 * @param {string} kept - Its second name, which must not exist
 * @returns {Promise<void>}
 */
export const keepAs = async (path, kept) => {
  for (const suffix of SIDECARS) {
    if (pathExistsSync(`${path}${suffix}`)) {
      await rename(`${path}${suffix}`, `${kept}${suffix}`);
    }
  }

  try {
    await link(path, kept);
  } catch (error) {
    if (!NO_LINKS.has(/** @type {{ code: string }} */ (error).code)) {
      throw error;
    }

    await copyFile(path, kept, constants.COPYFILE_EXCL);
    await chmod(kept, 0o600);
  }

  await syncDir(dirname(kept));
};

/**
 * Renames a database over whatever is at a path, in one step.
 *
 * @param {string} from - The database
 * @param {string} path - Where it goes
 * @returns {Promise<void>}
 */
export const putInPlace = async (from, path) => {
  for (const suffix of SIDECARS) {
    if (pathExistsSync(`${from}${suffix}`)) {
      await rename(`${from}${suffix}`, `${path}${suffix}`);
    }
  }

  await rename(from, path);
  await syncDir(dirname(path));
};

/**
 * Removes a database that this run made, with what belongs to it.
 *
 * @param {string} path - The database
 * @returns {Promise<void>}
 */
export const removeDatabase = async path => {
  for (const file of [...sqliteFiles(path), `${path}-journal`]) {
    await rm(file, { force: true });
  }
};

/**
 * Makes a new empty file that only the owner may read, for a database that
 * SQLite then fills.
 *
 * @param {string} path - The file, which must not exist
 * @returns {Promise<void>}
 */
export const createPrivateFile = async path => {
  await using handle = await open(path, 'wx', 0o600);

  await handle.sync();
};
