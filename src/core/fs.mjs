import { constants } from 'node:fs';
import { access, lstat, readFile, stat } from 'node:fs/promises';

import { TEXT_FILE_MAX_BYTES } from './constants.mjs';
import { isNotFound, openNoFollow } from './file-entry.mjs';

export { syncDir, writeFileAtomic, writeJsonAtomic } from './atomic-write.mjs';
export { isNotFound, openNoFollow, pathExists } from './file-entry.mjs';
export { readFrom } from './file-follow.mjs';
export { readTail, readTailOrGzipped } from './file-tail.mjs';

/** @import { Stats } from 'node:fs' */
/** @import { ReadLimit } from './types.d.ts' */

/**
 * Parsed JSON of a file the daemon wrote itself, or `fallback` when it is
 * missing. `T` comes from the type the caller declares for the result.
 *
 * @template T
 * @template F
 * @param {string} path - The file to read
 * @param {F} fallback - The value for a missing file
 * @returns {Promise<T | F>} The parsed contents, or the fallback
 */
export const readJson = async (path, fallback) => {
  let text;

  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (isNotFound(error)) {
      return fallback;
    }

    throw error;
  }

  return JSON.parse(text);
};

/**
 * Whether a path exists and this process can use it as asked. Any failure,
 * a permission error included, counts as no.
 *
 * @param {string} path - The path
 * @param {number} [mode] - The access to check, `F_OK` for existence
 * @returns {Promise<boolean>} True when it can
 */
export const isAccessible = async (path, mode = constants.F_OK) => {
  try {
    await access(path, mode);

    return true;
  } catch {
    return false;
  }
};

/**
 * A file's text, or null when it cannot be read. Follows links, unlike
 * `readTextFile`: files under /etc, /sys and /proc often are ones.
 *
 * @param {string} path - The file
 * @returns {Promise<string | null>} The text
 */
export const readFileOrNull = async path => {
  try {
    const text = await readFile(path, 'utf8');

    return text;
  } catch {
    return null;
  }
};

/**
 * The `lstat` of a path, or null when it cannot be read.
 *
 * @param {string} path - Any path
 * @returns {Promise<Stats | null>} Its stats
 */
export const lstatOrNull = async path => {
  try {
    const info = await lstat(path);

    return info;
  } catch {
    return null;
  }
};

/**
 * The gid that owns a path (following links), or null when it is missing.
 *
 * @param {string} path - The path
 * @returns {Promise<number | null>} The gid
 */
export const gidOrNull = async path => {
  try {
    const info = await stat(path);

    return info.gid;
  } catch {
    return null;
  }
};

/**
 * Contents of a regular file, or null when it is missing or not a regular
 * file. For files an agent can write, like `openNoFollow`.
 *
 * @param {string} path - The file to read
 * @param {ReadLimit} [options] - The most bytes read from its start
 * @returns {Promise<string | null>} The text, cut at `maxBytes`
 */
export const readTextFile = async (path, options = {}) => {
  const opened = await openNoFollow(path, 'file');

  if (!opened) {
    return null;
  }

  await using handle = opened.handle;

  const length = Math.min(opened.size, options.maxBytes ?? TEXT_FILE_MAX_BYTES);
  const buffer = Buffer.alloc(length);

  await handle.read(buffer, 0, length, 0);

  return buffer.toString('utf8');
};

/**
 * Parsed JSON of a regular file an agent can write: the type the caller
 * names is a shape to check, not a promise.
 *
 * @template T
 * @param {string} path - The file to read
 * @param {ReadLimit} [options] - The most bytes read from its start
 * @returns {Promise<T | null>} The value, or null when the file is missing,
 * longer than that, not a regular file or not valid JSON
 */
export const readJsonFile = async (path, options) => {
  const text = await readTextFile(path, options);

  if (text === null) {
    return null;
  }

  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};
