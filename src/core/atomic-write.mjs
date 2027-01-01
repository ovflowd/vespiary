/** @import { AtomicWriteOptions } from "./types.d.ts" */

import { randomBytes } from 'node:crypto';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

/**
 * Fsyncs a directory so a rename in it survives a power cut.
 *
 * @param {string} dir - The directory
 * @returns {Promise<void>}
 */
export const syncDir = async dir => {
  try {
    await using handle = await open(dir, 'r');

    await handle.sync();
  } catch {
    // Some filesystems (and Windows) refuse fsync on directories; the rename
    // itself is still atomic.
  }
};

/** The temp file `writeFileAtomic` writes first. */
const TEMP_NAME = /^\.(.+)\.[\da-f]{12}\.tmp$/;

/**
 * The file that a folder entry is, or was going to be: a stop in the middle of
 * `writeFileAtomic` leaves its temp file.
 *
 * @param {string} name - The entry's name
 * @returns {string} The name of the file it was written for
 */
export const writtenFor = name => TEMP_NAME.exec(name)?.[1] ?? name;

/**
 * Writes to a sibling temp file, fsyncs it, renames it over the target, then
 * fsyncs the directory so the rename survives a power cut.
 *
 * @param {string} path - The file to write
 * @param {string | Uint8Array} data - The new contents
 * @param {AtomicWriteOptions} [options] - The file mode, 0600 by default
 * @returns {Promise<void>}
 */
export const writeFileAtomic = async (path, data, options = {}) => {
  const dir = dirname(path);

  await mkdir(dir, { recursive: true, mode: 0o700 });

  const suffix = randomBytes(6).toString('hex');
  const tmp = join(dir, `.${basename(path)}.${suffix}.tmp`);

  {
    await using cleanup = new AsyncDisposableStack();

    cleanup.defer(() => rm(tmp, { force: true }));

    {
      await using handle = await open(tmp, 'wx', options.mode ?? 0o600);

      await handle.writeFile(data);
      await handle.sync();
    }

    await rename(tmp, path);

    cleanup.move();
  }

  await syncDir(dir);
};

/**
 * Writes a value as pretty-printed JSON, atomically.
 *
 * @param {string} path - The file to write
 * @param {unknown} value - The value to serialize
 * @param {AtomicWriteOptions} [options] - The file mode, 0600 by default
 * @returns {Promise<void>}
 */
export const writeJsonAtomic = async (path, value, options) => {
  await writeFileAtomic(path, `${JSON.stringify(value, null, 2)}\n`, options);
};
