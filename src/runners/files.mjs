import { chmod, rm, truncate } from 'node:fs/promises';

import { writeFileAtomic } from '#core/atomic-write.mjs';
import { isNotFound, pathExists } from '#core/file-entry.mjs';
import { readTextFile } from '#core/fs.mjs';

/** @import { RunnerFiles } from './types.d.ts' */

/**
 * Writes the files slot users and the orchestrator read. Unchanged files are
 * left alone, so a tick that changes nothing touches nothing.
 *
 * @returns {RunnerFiles} The file operations
 */
export const createRunnerFiles = () => ({
  /**
   * Writes a file atomically with a mode, unless it already holds `content`.
   *
   * @param {string} path - The file
   * @param {string} content - What it should hold
   * @param {number} mode - Its mode
   * @returns {Promise<boolean>} Whether it was written
   */
  async write(path, content, mode) {
    const current = await readTextFile(path);

    if (current === content) {
      return false;
    }

    await writeFileAtomic(path, content, { mode });
    // The umask can take bits off the mode open() was given.
    await chmod(path, mode);

    return true;
  },
  /**
   * Deletes a file; a missing one is fine.
   *
   * @param {string} path - The file
   * @returns {Promise<void>}
   */
  async remove(path) {
    await rm(path, { force: true });
  },
  /**
   * Empties a file that is the daemon's in a directory only root changes; a
   * missing one is fine. An install from before that has root's file in the
   * daemon's directory, which is deleted instead.
   *
   * @param {string} path - The file
   * @returns {Promise<void>}
   */
  async clear(path) {
    try {
      await truncate(path);
    } catch (error) {
      if (!isNotFound(error)) {
        await rm(path, { force: true });
      }
    }
  },
  exists: pathExists,
});
