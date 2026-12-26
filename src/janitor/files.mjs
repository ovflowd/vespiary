import { createWriteStream } from 'node:fs';
import {
  lstat,
  readdir,
  readlink,
  realpath,
  rm,
  statfs,
  unlink,
  utimes,
} from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';

import { MINUTE_MS } from '#core/constants.mjs';
import { forbidden, invalid } from '#core/errors.mjs';
import { isNotFound, openNoFollow } from '#core/file-entry.mjs';
import { lstatOrNull } from '#core/fs.mjs';
import { removeTree } from '#executor/remove-tree.mjs';

import { MTIME_DEPTH, MTIME_SKIP, SIZE_SCAN_LIMIT } from './constants.mjs';

/** @import { Dirent, Stats } from 'node:fs' */
/** @import { DiskUsage } from './types.d.ts' */

/**
 * How full the filesystem holding `path` is.
 *
 * @param {string} path - Any path on the filesystem
 * @returns {Promise<DiskUsage>} The used share (one decimal) and the bytes
 * still available
 */
export const diskUsage = async path => {
  const info = await statfs(path);
  const total = info.blocks * info.bsize;

  return {
    usedPct:
      total > 0 ? Math.round((1 - info.bavail / info.blocks) * 1000) / 10 : 0,
    freeBytes: info.bavail * info.bsize,
  };
};

/**
 * The working directory and open files of one process.
 *
 * @param {string} pid - The process id
 * @returns {Promise<string[]>} Absolute paths; what could be read when the
 * process is gone or not ours to inspect
 */
const processPaths = async pid => {
  let cwd;
  let fds;
  try {
    cwd = await readlink(`/proc/${pid}/cwd`);
  } catch {
    return [];
  }

  try {
    fds = await readdir(`/proc/${pid}/fd`);
  } catch {
    return [cwd];
  }

  const targets = await Promise.all(
    fds.map(fd => readlink(`/proc/${pid}/fd/${fd}`).catch(() => ''))
  );

  return [cwd, ...targets.filter(target => target.startsWith('/'))];
};

/**
 * Directories some process uses as cwd or has files open in (Linux `/proc`;
 * empty elsewhere).
 *
 * @returns {Promise<Set<string>>} The paths in use
 */
export const busyPaths = async () => {
  /** @type {Set<string>} */
  const busy = new Set();
  let names;
  try {
    names = await readdir('/proc');
  } catch {
    return busy;
  }

  for (const pid of names.filter(name => /^\d+$/.test(name))) {
    const paths = await processPaths(pid);
    for (const path of paths) {
      busy.add(path);
    }
  }

  return busy;
};

/**
 * The directories directly inside `path`.
 *
 * @param {string} path - A directory
 * @returns {Promise<string[]>} Their full paths; empty when `path` is missing
 */
export const listDirs = async path => {
  try {
    const entries = await readdir(path, { withFileTypes: true });

    return entries
      .filter(entry => entry.isDirectory())
      .map(entry => join(path, entry.name));
  } catch (error) {
    if (isNotFound(error)) {
      return [];
    }

    throw error;
  }
};

/**
 * Whether `path` is a directory itself, not a symlink to one.
 *
 * @param {string} path - Any path
 * @returns {Promise<boolean>} True for a real directory
 */
export const isDirectory = async path => {
  const info = await lstatOrNull(path);

  return info?.isDirectory() ?? false;
};

/**
 * The newest mtime of one directory entry: its own, or for a real directory the
 * newest under it.
 *
 * @param {Dirent} entry - The entry
 * @param {string} path - Its full path
 * @param {number} depth - The levels left above it
 * @returns {Promise<number>} The newest mtime, in ms
 */
const entryMtime = async (entry, path, depth) => {
  const own = await lstat(path);
  if (!entry.isDirectory() || entry.isSymbolicLink()) {
    return own.mtimeMs;
  }

  const nested = await newestMtime(path, depth - 1);

  return Math.max(nested, own.mtimeMs);
};

/**
 * Newest mtime under `path` (to `depth` levels, skipping node_modules and
 * .git), so a worktree someone touched recently is never idle because its top
 * directory is old.
 *
 * @param {string} path - A file or directory
 * @param {number} [depth] - How many levels to descend
 * @returns {Promise<number>} The newest mtime, in ms
 */
export const newestMtime = async (path, depth = MTIME_DEPTH) => {
  const info = await lstat(path);
  if (!info.isDirectory() || depth <= 0) {
    return info.mtimeMs;
  }

  let newest = info.mtimeMs;
  const entries = await readdir(path, { withFileTypes: true });
  for (const entry of entries) {
    if (MTIME_SKIP.has(entry.name)) {
      continue;
    }

    const mtime = await entryMtime(entry, join(path, entry.name), depth).catch(
      () => 0
    );
    newest = Math.max(newest, mtime);
  }

  return newest;
};

/**
 * Apparent size of a tree (symlinks not followed), stopping after a bounded
 * number of entries.
 *
 * @param {string} path - A file or directory
 * @returns {Promise<number>} The total size in bytes
 */
export const treeSize = async path => {
  let total = 0;
  let seen = 0;
  /** @type {string[]} */
  const stack = [path];
  while (stack.length > 0 && seen < SIZE_SCAN_LIMIT) {
    const current = /** @type {string} */ (stack.pop());
    const info = await lstatOrNull(current);
    if (!info) {
      continue;
    }

    seen++;
    total += info.size;

    if (info.isDirectory()) {
      const names = await readdir(current).catch(() => []);
      stack.push(...names.map(name => join(current, name)));
    }
  }

  return total;
};

/**
 * Whether a process uses `path` or anything under it.
 *
 * @param {string} path - A directory
 * @param {Set<string>} busy - The paths in use
 * @returns {boolean} True when it is in use
 */
export const inUse = (path, busy) => {
  const prefix = path.endsWith(sep) ? path : path + sep;

  return busy
    .values()
    .some(entry => entry === path || entry.startsWith(prefix));
};

/**
 * Deletes a directory only when it lies inside one of `roots` and is not
 * itself a symlink. Only the folder it is in is resolved: an agent can replace
 * its scratch at any time, and must not choose what is deleted instead.
 *
 * @param {string} path - The directory
 * @param {string[]} roots - The directories it must lie in
 * @returns {Promise<void>}
 */
export const safeRemoveTree = async (path, roots) => {
  const info = await lstat(path);
  if (info.isSymbolicLink()) {
    throw forbidden('refusing to delete a symlink');
  }

  const target = resolve(path);
  const parent = await realpath(dirname(target));
  const resolvedRoots = await Promise.all(
    roots.map(root => realpath(root).catch(() => root))
  );
  const inside = resolvedRoots.some(
    root =>
      parent === root ||
      parent.startsWith(root.endsWith(sep) ? root : root + sep)
  );
  if (!inside) {
    throw forbidden(`refusing to delete outside ${roots.join(', ')}`);
  }

  await removeTree(join(parent, basename(target)), {
    timeoutMs: 15 * MINUTE_MS,
  });
};

/**
 * Gzips a log in place. Job logs sit in directories the agent can write: the
 * log is read only if it is still a regular file, and the copy is created
 * exclusively so a planted `.gz` symlink cannot redirect the write.
 *
 * @param {string} path - The log
 * @returns {Promise<void>}
 */
export const gzipFile = async path => {
  const opened = await openNoFollow(path, 'file');
  if (!opened) {
    throw invalid('not a regular file');
  }

  const info = await opened.handle.stat();
  const output = createWriteStream(`${path}.gz`, { flags: 'wx', mode: 0o600 });
  try {
    await pipeline(opened.handle.createReadStream(), createGzip(), output);
  } catch (error) {
    if (!output.pending) {
      await rm(`${path}.gz`, { force: true });
    }

    throw error;
  }

  await utimes(`${path}.gz`, info.atime, info.mtime);
  await unlink(path);
};
