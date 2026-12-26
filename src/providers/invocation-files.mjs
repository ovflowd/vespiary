import { writeFileAtomic } from '#core/atomic-write.mjs';
import { pathExists } from '#core/file-entry.mjs';

/** @import { FileToWrite } from './types.d.ts' */

/**
 * Writes an invocation's files before launch; `onlyIfMissing` ones are left
 * alone when they exist.
 *
 * @param {FileToWrite[]} files - The invocation's files
 * @returns {Promise<string[]>} The paths written
 */
export const writeInvocationFiles = async files => {
  /** @type {string[]} */
  const written = [];
  for (const file of files) {
    if (file.onlyIfMissing) {
      const exists = await pathExists(file.path);
      if (exists) {
        continue;
      }
    }

    await writeFileAtomic(file.path, file.content, { mode: file.mode });
    written.push(file.path);
  }

  return written;
};
