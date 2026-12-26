/**
 * Deletes trees that jobs of the agent user can write: scratch, account homes,
 * worktrees. Their processes may still run and put a link where a folder was
 * between two steps of the daemon. So on Linux each folder is opened without
 * following links, and its entries are listed and deleted through that open
 * folder, never by their full path.
 */
import { randomUUID } from 'node:crypto';
import {
  access,
  chmod,
  open,
  opendir,
  readFile,
  rename,
  rm,
  rmdir,
  unlink,
} from 'node:fs/promises';
import { basename, dirname } from 'node:path';

import { FOLDER_FLAGS } from '#cluster/files/directory.mjs';
import { MINUTE_MS } from '#core/constants.mjs';
import { conflict } from '#core/errors.mjs';
import { isNotFound } from '#core/file-entry.mjs';

import { changeable, pathForHand } from './git-jail/fixed.mjs';

/** How often a folder that fills up again is emptied before it stays. */
const MAX_PASSES = 5;

/**
 * Folders open inside each other, with two descriptors each. One further down
 * is moved to the top of the tree and emptied from there.
 */
const MAX_DEPTH = 32;

/** How many names are read, and files deleted, at a time. */
const BATCH = 64;

/** A job's slot and the daemon's start wait for it. The janitor does the rest. */
const TIMEOUT_MS = MINUTE_MS;

const OWNER_ALL = 0o700;

/** What `rmdir` says of a folder with entries, or of no folder any more. */
const NOT_EMPTY = new Set(['ENOTEMPTY', 'EEXIST', 'ENOTDIR']);

/** The daemon's user may not delete the entry. */
const DENIED = new Set(['EACCES', 'EPERM']);

const MOUNTED =
  'something is mounted in it: find that with `findmnt` and unmount it first';

/**
 * What to do about files of another user, where the path stays what it is. The
 * time comes before the word to remove, as a job's error is also shown cut short.
 */
const BY_HAND =
  '. While no job runs, the owner must remove that whole folder, never a part of it by its own path: a job can lead that elsewhere. If the empty folder itself stays, the janitor takes it';

/**
 * @typedef {object} Removal
 * @property {string} label - The tree's path as people know it
 * @property {boolean} fixed - Whether a person can delete by that path
 * @property {string} top - The open top folder of the tree
 * @property {number} moved - Folders moved there so far
 * @property {number} outside - The descriptor of the folder the tree is in
 * @property {Error | null} problem - Why the first entry that stays does
 * @property {AbortSignal} signal - Ends it after the timeout
 * @property {(folder: string) => Promise<boolean>} mayGo - Whether the open top
 * folder may be emptied
 */

/**
 * @typedef {object} Entry
 * @property {Buffer} path - Its path through the open folder it is in
 * @property {boolean} [denied] - The daemon's user may not delete it, only
 * what is in it
 */

/**
 * The error code of a failed file operation.
 *
 * @param {unknown} error - The thrown value
 * @returns {string} The code, or an empty string
 */
const codeOf = error =>
  /** @type {NodeJS.ErrnoException} */ (error)?.code ?? '';

/**
 * An entry of an open folder. Names are bytes, not always valid UTF-8.
 *
 * @param {string} base - The open folder
 * @param {Buffer} name - The entry's name
 * @returns {Buffer} The path
 */
const inside = (base, name) => Buffer.concat([Buffer.from(`${base}/`), name]);

/**
 * Remembers why the first entry has to stay. The others still go. Whoever reads
 * this can delete by a path from it, and a job can put a link in the place of any
 * folder in the tree. So it names the tree, never what is in it.
 *
 * @param {Removal} removal - The removal
 * @param {unknown} error - Why the entry stays
 * @returns {void}
 */
const keep = (removal, error) => {
  const code = codeOf(error);
  let reason = code || /** @type {Error} */ (error).message;
  if (code === 'EBUSY') {
    reason = MOUNTED;
  } else if (DENIED.has(code)) {
    reason = `${code}, the daemon's user may not${removal.fixed ? BY_HAND : ''}`;
  }

  removal.problem ??= conflict(
    `could not delete all of ${removal.label}: ${reason}`,
    undefined,
    error
  );
};

/**
 * Deletes a file, a link or an empty folder.
 *
 * @param {Buffer} path - Its path through the open folder it is in
 * @returns {Promise<boolean>} False for a folder with entries, and for an
 * entry that was replaced meanwhile
 */
const removeEntry = async path => {
  try {
    await unlink(path);

    return true;
  } catch (error) {
    if (isNotFound(error)) {
      return true;
    }

    if (codeOf(error) !== 'EISDIR') {
      throw error;
    }
  }

  try {
    await rmdir(path);

    return true;
  } catch (error) {
    if (NOT_EMPTY.has(codeOf(error))) {
      return false;
    }

    if (isNotFound(error)) {
      return true;
    }

    throw error;
  }
};

/**
 * The mount an open folder is on.
 *
 * @param {number} fd - Its descriptor
 * @returns {Promise<string>} The mount's id
 */
const mountOf = async fd => {
  const info = await readFile(`/proc/self/fdinfo/${fd}`, 'utf8');

  return /^mnt_id:\s*(\d+)$/m.exec(info)?.[1] ?? '';
};

/**
 * The names in an open folder, some at a time.
 *
 * @param {string} base - The open folder
 * @returns {AsyncGenerator<Buffer[]>} The names
 */
const namesIn = async function* (base) {
  const encoding = /** @type {BufferEncoding} */ (
    /** @type {unknown} */ ('buffer')
  );
  const dir = await opendir(base, { encoding, bufferSize: BATCH });
  /** @type {Buffer[]} */
  let names = [];
  for await (const entry of dir) {
    names.push(/** @type {Buffer} */ (/** @type {unknown} */ (entry.name)));
    if (names.length === BATCH) {
      yield names;
      names = [];
    }
  }

  yield names;
};

/**
 * Deletes some entries of an open folder.
 *
 * @param {Removal} removal - The removal
 * @param {Entry[]} entries - The entries
 * @param {number} depth - How deep in the tree they are
 * @returns {Promise<boolean>} Whether none of them has to stay
 */
const removeEntries = async (removal, entries, depth) => {
  let clear = true;
  /** @type {Entry[]} */
  const folders = [];
  // Never rejects: one still running must not see its folder's descriptor
  // closed and given to another file.
  await Promise.all(
    entries.map(async entry => {
      try {
        const gone = await removeEntry(entry.path);
        if (!gone) {
          folders.push(entry);
        }
      } catch (error) {
        if (DENIED.has(codeOf(error))) {
          folders.push({ ...entry, denied: true });
        } else {
          keep(removal, error);
          clear = false;
        }
      }
    })
  );

  for (const folder of folders) {
    try {
      const gone = await removeFolder(removal, folder, depth);
      clear &&= gone;
    } catch (error) {
      removal.signal.throwIfAborted();
      keep(removal, error);
      clear = false;
    }
  }

  return clear;
};

/**
 * Empties a folder once.
 *
 * @param {Removal} removal - The removal
 * @param {Entry} folder - The folder
 * @param {number} depth - How deep in the tree it is
 * @returns {Promise<boolean>} Whether none of its entries has to stay
 */
const emptyFolder = async (removal, { path, denied }, depth) => {
  removal.signal.throwIfAborted();
  await using handle = await open(path, FOLDER_FLAGS);
  if (denied) {
    // `rmdir` tells of a mount only where the daemon's user may delete.
    const mount = await mountOf(handle.fd);
    const expected = await mountOf(removal.outside);
    if (mount !== expected) {
      throw new Error(MOUNTED);
    }
  }

  const base = `/proc/self/fd/${handle.fd}`;
  if (depth === 0) {
    const may = await removal.mayGo(base);
    if (!may) {
      return false;
    }
  }

  const { uid, mode } = await handle.stat();
  if (uid === process.getuid?.() && (mode & OWNER_ALL) !== OWNER_ALL) {
    await chmod(base, OWNER_ALL);
  }

  if (depth === MAX_DEPTH) {
    await rename(path, `${removal.top}/${randomUUID()}`);
    removal.moved += 1;

    return true;
  }

  if (depth === 0) {
    removal.top = base;
  }

  let clear = true;
  for await (const names of namesIn(base)) {
    removal.signal.throwIfAborted();
    const entries = names.map(name => ({ path: inside(base, name) }));
    const gone = await removeEntries(removal, entries, depth + 1);
    clear &&= gone;
  }

  return clear;
};

/**
 * Deletes a folder with everything in it.
 *
 * @param {Removal} removal - The removal
 * @param {Entry} folder - The folder
 * @param {number} depth - How deep in the tree it is
 * @returns {Promise<boolean>} False when an entry has to stay
 */
const removeFolder = async (removal, folder, depth) => {
  for (let pass = 0; pass < MAX_PASSES;) {
    const { moved } = removal;
    try {
      const clear = await emptyFolder(removal, folder, depth);
      // What was moved to the top still goes, whatever else has to stay.
      if (!clear && (depth > 0 || removal.moved === moved)) {
        return false;
      }
    } catch (error) {
      // Gone, or a link or file by now: the next step deletes that.
      if (!isNotFound(error) && codeOf(error) !== 'ENOTDIR') {
        throw error;
      }
    }

    const gone = await removeEntry(folder.path);
    if (gone) {
      return true;
    }

    // Folders moved to the top are work left there, not somebody's new files.
    if (removal.moved === moved) {
      pass += 1;
    }
  }

  throw new Error('a process keeps writing to it');
};

/** @returns {Promise<boolean>} True for any folder */
const always = async () => true;

/**
 * Deletes a file or a tree which processes of another user may be changing,
 * and nothing outside it: links are deleted, never followed, and a folder
 * something is mounted on stays. The folder `path` is in must be one that only
 * the daemon's user can replace. A missing tree is no error.
 *
 * Everything that can go goes, then it throws for what had to stay. A folder
 * processes keep writing to ends it too, after a few passes or the timeout.
 *
 * Windows and macOS have no second user for jobs, and no way to do this in
 * Node: there it is a plain recursive `rm`.
 *
 * @param {string} path - The tree
 * @param {{ timeoutMs?: number, mayGo?: Removal['mayGo'] }} [options] - How
 * long it may take, and what says whether a folder goes. It is asked about the
 * one that is open, as another one can have the name by then
 * @returns {Promise<void>}
 * @throws {VespiaryError} E_CONFLICT when something is left
 */
export const removeTree = async (
  path,
  { timeoutMs = TIMEOUT_MS, mayGo = always } = {}
) => {
  if (process.platform !== 'linux') {
    const may = await mayGo(path);
    if (may) {
      await rm(path, { recursive: true, force: true });
    }

    return;
  }

  // Without it every entry would look deleted already.
  await access('/proc/self/fd');
  await using stack = new AsyncDisposableStack();
  let parent;
  try {
    const opened = await open(dirname(path), FOLDER_FLAGS);
    parent = stack.use(opened);
  } catch (error) {
    if (isNotFound(error)) {
      return;
    }

    throw error;
  }

  const folder = await parent.stat();
  const { shown, plain } = pathForHand(path);
  /** @type {Removal} */
  const removal = {
    label: shown,
    fixed: plain && !changeable(folder),
    top: '',
    moved: 0,
    outside: parent.fd,
    problem: null,
    signal: AbortSignal.timeout(timeoutMs),
    mayGo,
  };
  const tree = {
    path: inside(`/proc/self/fd/${parent.fd}`, Buffer.from(basename(path))),
  };
  try {
    await removeEntries(removal, [tree], 0);
  } catch (error) {
    throw conflict(
      `could not delete all of ${shown} in time: a process may still write to it`,
      undefined,
      error
    );
  }

  if (removal.problem) {
    throw removal.problem;
  }
};
