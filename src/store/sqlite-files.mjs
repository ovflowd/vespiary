/**
 * SQLite locks its files with POSIX advisory locks, which belong to the
 * process and the file, not to a descriptor: closing any descriptor this
 * process has on the database or its -shm drops every lock SQLite holds on
 * it, and SQLite never takes them back. Another program that opens the
 * database then believes it is alone: it rebuilds -shm under the daemon's
 * mapping (SIGBUS), or deletes -wal and -shm on exit while the daemon still
 * writes to them. So nothing in the daemon opens these files but SQLite:
 * these helpers change and check them by path, never through a descriptor.
 */
import { chmodSync } from 'node:fs';
import { readdir, readFile, readlink, realpath, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { isNotFound } from '#core/file-entry.mjs';

import {
  DELETED_LINK_SUFFIX,
  POSIX_LOCK_LINE,
  PROC_FD_DIR,
  PROC_FDINFO_DIR,
  SQLITE_FILE_MODE,
} from './constants.mjs';

/** @import { StoreFileHealth } from './types.d.ts' */

/**
 * @typedef {object} OpenFile
 * @property {string} file - The path the descriptor was opened with
 * @property {boolean} deleted - Whether that path no longer names it
 * @property {string} inode - Its inode number
 * @property {boolean} locked - Whether a POSIX lock was taken through it
 */

/**
 * The database file and the two files WAL mode keeps next to it.
 *
 * @param {string} path - The database file
 * @returns {[string, string, string]} The database, -wal and -shm
 */
export const sqliteFiles = path => [path, `${path}-wal`, `${path}-shm`];

/**
 * Makes the database's files owner-only, by path: chmod(2) opens no
 * descriptor, so it drops no lock. Missing files are skipped.
 *
 * @param {string} path - The database file
 * @returns {void}
 */
export const restrictSqliteFiles = path => {
  for (const file of sqliteFiles(path)) {
    try {
      chmodSync(file, SQLITE_FILE_MODE);
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') {
        throw error;
      }
    }
  }
};

/**
 * The database file with its symlinks resolved, as SQLite resolves it before
 * it names -wal and -shm; a deleted one by its folder's real path.
 *
 * @param {string} path - The database file
 * @returns {Promise<string>} Its absolute path without symlinks
 */
const resolveDatabase = async path => {
  try {
    const resolved = await realpath(path);

    return resolved;
  } catch (error) {
    if (!isNotFound(error)) {
      throw error;
    }

    const dir = await realpath(dirname(path));

    return join(dir, basename(path));
  }
};

/**
 * This process's descriptors on any of `files`, with the inode each one has
 * open and whether it holds a lock: stat(2) through `/proc/self/fd` follows
 * the descriptor to the file it holds, deleted or not, without opening it
 * again, and `/proc/self/fdinfo` lists the locks taken through it.
 *
 * @param {string[]} files - Absolute paths without symlinks
 * @returns {Promise<OpenFile[]>} One entry per descriptor
 */
const openFilesOf = async files => {
  const fds = await readdir(PROC_FD_DIR);
  // All at once: one after another, a daemon with hundreds of descriptors
  // keeps every status page waiting for them.
  const targets = await Promise.all(
    fds.map(fd => readlink(join(PROC_FD_DIR, fd)).catch(() => null))
  );
  /** @type {OpenFile[]} */
  const found = [];

  for (const [index, fd] of fds.entries()) {
    const link = join(PROC_FD_DIR, fd);
    const target = targets[index];
    const deleted = target?.endsWith(DELETED_LINK_SUFFIX) ?? false;
    const file = deleted
      ? target?.slice(0, -DELETED_LINK_SUFFIX.length)
      : target;

    if (!file || !files.includes(file)) {
      continue;
    }

    const info = await stat(link, { bigint: true }).catch(() => null);
    const fdinfo = await readFile(join(PROC_FDINFO_DIR, fd), 'utf8').catch(
      () => null
    );

    if (info && fdinfo !== null) {
      found.push({
        file,
        deleted,
        inode: String(info.ino),
        locked: POSIX_LOCK_LINE.test(fdinfo),
      });
    }
  }

  return found;
};

/**
 * The inodes this process holds a POSIX lock on. A lock shows in the fdinfo
 * of the descriptor it was taken through, which for a file several
 * connections share is only one of them. The kernel writes each fdinfo
 * whole in one read; `/proc/locks` lists every lock on the host a page at a
 * time, and the locks other processes take and drop between two pages shift
 * its lines, so a read of it can miss one of ours.
 *
 * @param {OpenFile[]} open - The descriptors
 * @returns {Set<string>} The inode numbers
 */
const lockedInodes = open =>
  new Set(open.filter(entry => entry.locked).map(entry => entry.inode));

/**
 * The file names of open files, each once.
 *
 * @param {OpenFile[]} entries - The descriptors
 * @returns {string[]} Their files' names
 */
const namesOf = entries => [
  ...new Set(entries.map(entry => basename(entry.file))),
];

/**
 * What is wrong with this process's hold on a SQLite database in WAL mode
 * (Linux only): files it has open that were deleted, and the database or
 * -shm open without a lock, which a connection keeps for as long as it is
 * open (-wal never has one). Null where `/proc` cannot tell, and where this
 * process has no descriptor on the database itself, so it saw nothing.
 *
 * @param {string} path - The database file
 * @returns {Promise<StoreFileHealth | null>} The files by name, or null
 */
export const inspectSqliteFiles = async path => {
  if (process.platform !== 'linux') {
    return null;
  }

  try {
    const database = await resolveDatabase(path);
    const files = sqliteFiles(database);
    const open = await openFilesOf(files);

    if (!open.some(entry => entry.file === files[0])) {
      return null;
    }

    const locked = lockedInodes(open);

    return {
      deleted: namesOf(open.filter(entry => entry.deleted)),
      unlocked: namesOf(
        open.filter(
          entry => entry.file !== files[1] && !locked.has(entry.inode)
        )
      ),
    };
  } catch {
    return null;
  }
};

/**
 * Refuses a copy that `PRAGMA quick_check` found fault with.
 *
 * @param {Array<Record<string, unknown>>} rows - What it answered
 * @returns {void}
 * @throws {Error} When the copy is damaged
 */
export const assertSoundCopy = rows => {
  const result = rows.map(row => String(row.quick_check)).join('; ');

  if (result !== 'ok') {
    throw new Error(`the copy failed its check: ${result}`);
  }
};

/**
 * Checks a copy of the database with `PRAGMA quick_check`, on a connection
 * of its own that only reads it.
 *
 * @param {string} file - The copy
 * @returns {void}
 * @throws {Error} When the copy is damaged
 */
export const checkSqliteCopy = file => {
  const copy = new DatabaseSync(file, { readOnly: true });

  try {
    assertSoundCopy(copy.prepare('PRAGMA quick_check').all());
  } finally {
    copy.close();
  }
};
