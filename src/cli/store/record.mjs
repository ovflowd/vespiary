import { rm } from 'node:fs/promises';
import { join } from 'node:path';

import { writeFileAtomic } from '#core/atomic-write.mjs';
import { readFileOrNull } from '#core/fs.mjs';

/** @import { MoveRecord } from './types.d.ts' */

/** The file in the data directory that keeps the last move. */
const RECORD = 'store-move.json';

/**
 * @param {string} home - The data directory
 * @param {MoveRecord} record - The move
 * @returns {Promise<void>}
 */
export const writeRecord = async (home, record) => {
  // It holds config.yaml as it was, so it is the owner's alone.
  await writeFileAtomic(join(home, RECORD), JSON.stringify(record), {
    mode: 0o600,
  });
};

/**
 * @param {string} home - The data directory
 * @returns {Promise<MoveRecord | null>} The last move, if there is one
 */
export const readRecord = async home => {
  const text = await readFileOrNull(join(home, RECORD));

  return text === null ? null : JSON.parse(text);
};

/**
 * @param {string} home - The data directory
 * @returns {Promise<void>}
 */
export const removeRecord = async home => {
  await rm(join(home, RECORD), { force: true });
};
