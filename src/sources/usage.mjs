import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { invalid } from '#core/errors.mjs';

import { PULL_WATCH_MS, TAR_ENTRY_OVERHEAD } from './constants.mjs';

/** @import { ExtractLimits } from './types.d.ts' */

/**
 * What a pull wrote so far: a tar file's size, or a tree's regular files
 * and their bytes. Stops counting once either passes its limit, so a huge
 * tree costs no more than the limits to look at.
 *
 * @param {string} path - The tar file or the tree
 * @param {ExtractLimits} limits - Where counting may stop
 * @returns {Promise<{ files: number, bytes: number }>} What is there
 */
const usageOf = async (path, limits) => {
  const top = await lstat(path).catch(() => null);

  if (!top?.isDirectory()) {
    return { files: 0, bytes: top?.size ?? 0 };
  }

  const usage = { files: 0, bytes: 0 };
  const folders = [path];

  while (folders.length > 0) {
    const folder = /** @type {string} */ (folders.pop());
    const names = await readdir(folder).catch(() => []);

    for (const name of names) {
      const full = join(folder, name);
      const info = await lstat(full).catch(() => null);

      if (info?.isDirectory()) {
        folders.push(full);
      } else if (info) {
        usage.files += 1;
        usage.bytes += info.size;
      }

      if (usage.files > limits.maxFiles || usage.bytes > limits.maxBytes) {
        return usage;
      }
    }
  }

  return usage;
};

/**
 * Watches what a pull writes to `path` and aborts it once it passes the
 * project's limits, so a huge remote root stops filling the disk long
 * before the timeout. A tar file may pass `maxBytes` by its headers and
 * padding, at most `TAR_ENTRY_OVERHEAD` per file. The tree or tar is
 * checked exactly afterwards; this only bounds what can land meanwhile.
 *
 * @param {{ path: string, tar: boolean }} target - What the pull writes,
 * and whether it is a tar file
 * @param {ExtractLimits} limits - The project's limits
 * @returns {{ signal: AbortSignal, stop: () => void, check: () => void }}
 * The signal to kill the tool with, how to stop watching, and a check that
 * throws when the watch aborted it
 */
export const watchPull = (target, limits) => {
  const controller = new AbortController();
  const cap = target.tar
    ? {
        maxBytes: limits.maxBytes + (limits.maxFiles + 1) * TAR_ENTRY_OVERHEAD,
        maxFiles: Number.POSITIVE_INFINITY,
      }
    : limits;
  /** @type {string | null} */
  let over = null;
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  let stopped = false;

  /**
   * Measures once, aborting past the limits or looking again later.
   *
   * @returns {Promise<void>}
   */
  const tick = async () => {
    const usage = await usageOf(target.path, cap);

    if (usage.files > cap.maxFiles) {
      over = `the remote holds more than ${limits.maxFiles} files`;
    } else if (usage.bytes > cap.maxBytes) {
      over = `the remote holds more than ${limits.maxBytes} bytes`;
    }

    if (over) {
      controller.abort();
    } else if (!stopped) {
      timer = setTimeout(tick, PULL_WATCH_MS);
    }
  };

  timer = setTimeout(tick, PULL_WATCH_MS);

  return {
    signal: controller.signal,
    /**
     * Stops watching, once the tool ended.
     *
     * @returns {void}
     */
    stop: () => {
      stopped = true;
      clearTimeout(timer);
    },
    /**
     * Throws when the watch killed the tool.
     *
     * @returns {void}
     */
    check: () => {
      if (over) {
        throw invalid(over);
      }
    },
  };
};
