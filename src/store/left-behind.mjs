import { statSync } from 'node:fs';
import { join } from 'node:path';

import { SQLITE_FILE_NAME } from '#config/constants.mjs';
import { invalid } from '#core/errors.mjs';

import { openStore } from './index.mjs';
import { readMovedNote } from './moved.mjs';

/** @import { BootstrapConfig } from '#config/types.d.ts' */

/**
 * Whether an empty PostgreSQL is about to be taken by a data folder that holds
 * an installation in SQLite, as with a new `.env` or URL on an old one. All of
 * it would seem gone, and the files of its jobs would be removed.
 *
 * @param {BootstrapConfig['store']} store - The store's driver and URL
 * @param {string} home - The data directory
 * @returns {Promise<string | null>} What is wrong and what to do, or null
 */
export const leftBehind = async ({ driver, url }, home) => {
  const file = join(home, SQLITE_FILE_NAME);

  if (
    driver !== 'postgres' ||
    !statSync(file, { throwIfNoEntry: false })?.size
  ) {
    return null;
  }

  const database = openStore({ driver, url });

  try {
    const found = await database.get(
      "SELECT to_regclass('schema_migrations') IS NOT NULL AS used"
    );

    if (found?.used) {
      return null;
    }

    const note = readMovedNote(file);

    // After vespiary store move, what is there says where the data went.
    return note
      ? `the PostgreSQL database is empty, and not the one with your data. ${note.trim()}`
      : `${file} holds an installation and the PostgreSQL database is empty. To keep your data, go back to SQLite (with Compose, take COMPOSE_PROFILES and VESPIARY_STORE_URL out of .env; else set store.url back) and move it with vespiary store move. To start anew instead, move ${file} somewhere else`;
  } finally {
    await database.close();
  }
};

/**
 * @param {BootstrapConfig['store']} store - The store's driver and URL
 * @param {string} home - The data directory
 * @returns {Promise<void>} Rejects where `leftBehind` finds something wrong
 */
export const assertNotLeftBehind = async (store, home) => {
  const refused = await leftBehind(store, home);

  if (refused) {
    throw invalid(refused);
  }
};
