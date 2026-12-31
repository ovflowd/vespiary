import { open } from 'node:fs/promises';

import { copySnapshot } from './copy.mjs';
import { assertSoundCopy } from './sqlite-files.mjs';
import { openSqliteStore } from './sqlite.mjs';

/** @import { CopyReport, Store } from './types.d.ts' */

/**
 * Copies a store into a new SQLite file, one plain file with nothing beside
 * it, and checks it.
 *
 * @param {Store} source - The store
 * @param {string} file - An empty file, or none
 * @returns {Promise<CopyReport>} What was copied
 */
export const copyToSqliteFile = async (source, file) => {
  const target = openSqliteStore({ path: file });
  let report;

  try {
    // Without a log beside it, pages go to the file as the copy goes, rather
    // than all at the end. The file counts only once it is whole and synced.
    await target.exec('PRAGMA journal_mode = DELETE');
    await target.exec('PRAGMA synchronous = OFF');
    report = await copySnapshot(source, target);
    // Asked here, on the copy's thread: the daemon answers on this one.
    const rows = await target.all('PRAGMA quick_check');
    assertSoundCopy(rows);
  } finally {
    await target.close();
  }

  await using handle = await open(file, 'r');
  await handle.sync();

  return report;
};
