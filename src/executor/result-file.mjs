import { rm } from 'node:fs/promises';

import { writeFileAtomic } from '#core/atomic-write.mjs';
import { openNoFollow } from '#core/file-entry.mjs';

/** @import { WrapperRun } from './types.d.ts' */

/** How much of a result file is kept. The daemon shows less of it. */
const MAX_BYTES = 64 * 1024 * 1024;
const CUT = '[vespiary] cut after 64 MiB';

/**
 * Takes the job's keys out of the file its CLI wrote, as Codex does with its
 * last message. A file without one is not touched. A longer one than is read
 * here is cut, because what nobody searched must not stay.
 *
 * @param {WrapperRun} run - The launch
 * @returns {Promise<void>}
 */
export const maskResultFile = async ({ files, mask, mode }) => {
  try {
    const opened = await openNoFollow(files.result, 'file');
    if (!opened) {
      return;
    }
    await using handle = opened.handle;
    const bytes = Buffer.alloc(Math.min(opened.size, MAX_BYTES));
    await handle.read(bytes, 0, bytes.length, 0);
    const text = bytes.toString('utf8');
    let safe = mask.mask(text);
    if (opened.size > bytes.length) {
      // The first characters of a key can stand at the cut.
      safe = `${safe.slice(0, mask.openAt(safe))}\n${CUT}\n`;
    }
    if (safe !== text) {
      await writeFileAtomic(files.result, safe, { mode });
    }
  } catch {
    // The daemon might still be able to read it as it is.
    await rm(files.result, { force: true });
  }
};
