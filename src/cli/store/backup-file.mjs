/**
 * Opens a backup, a file from outside, as a database of this version.
 */
import { chmod, copyFile, realpath, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { invalid } from '#core/errors.mjs';
import { pathExistsSync } from '#core/file-entry.mjs';
import { readSettings } from '#services/restore-settings.mjs';
import { checkSource } from '#store/copy-schema.mjs';
import { openStore } from '#store/index.mjs';
import { migrate } from '#store/migrate.mjs';

/** @import { Row, Store } from '#store/types.d.ts' */

/**
 * @typedef {object} Fresh
 * @property {Map<string, string>} triggers - Their SQL by name
 * @property {Map<string, Row>} settings - The settings rows by section
 */

/**
 * What a new installation of this version has in its database.
 *
 * @returns {Promise<Fresh>} Its triggers and settings
 */
export const freshDatabase = async () => {
  const store = openStore({ driver: 'sqlite', path: ':memory:' });

  try {
    await migrate(store);
    const rows = await store.all(
      "SELECT name, sql FROM sqlite_master WHERE type = 'trigger'"
    );
    const settings = await readSettings(store);

    return {
      triggers: new Map(rows.map(row => [row.name, row.sql])),
      settings,
    };
  } finally {
    await store.close();
  }
};

/**
 * A backup is a file from outside. Vespiary makes no views and one virtual
 * table, and no trigger that is not its own may run in the copy.
 *
 * @param {Store} store - The copy, before anything is written to it
 * @param {Fresh['triggers']} own - The triggers of this version
 * @returns {Promise<void>}
 */
const takeOutForeign = async (store, own) => {
  const foreign = await store.get(
    "SELECT name FROM pragma_table_list WHERE schema = 'main' AND (type = 'view' OR (type = 'virtual' AND name <> 'job_prompts'))"
  );

  if (foreign) {
    throw invalid(
      `this is not a backup of Vespiary: it holds ${foreign.name}, which Vespiary does not make`
    );
  }

  const triggers = await store.all(
    "SELECT name, sql FROM sqlite_master WHERE type = 'trigger'"
  );

  for (const { name, sql } of triggers) {
    if (own.get(name) !== sql) {
      await store.exec(`DROP TRIGGER "${String(name).replaceAll('"', '""')}"`);
    }
  }
};

/**
 * Opens a copy of the backup, brought up to this version. The backup itself is
 * only read.
 *
 * @param {string} file - The backup
 * @param {{ folder: string, fresh: Fresh }} at - An empty folder for the
 * copy, and what a new database has
 * @returns {Promise<Store>} The copy
 */
export const openBackup = async (file, { folder, fresh }) => {
  if (!pathExistsSync(file)) {
    throw invalid(`there is no backup at ${file}`);
  }

  const info = await stat(file);

  if (!info.isFile()) {
    throw invalid(`${file} is not a file`);
  }

  // SQLite applies a log or journal beside a database, which whoever can make
  // files in that folder may have put there.
  const real = await realpath(file);
  const beside = ['-wal', '-journal']
    .map(suffix => `${real}${suffix}`)
    .find(name => pathExistsSync(name));

  if (beside) {
    throw invalid(
      `${beside} is beside the backup, which is one file alone: move it away`
    );
  }

  const copy = join(folder, 'backup.db');
  // Its bytes alone, so nothing that appears beside it meanwhile counts either.
  await copyFile(real, copy);
  await chmod(copy, 0o600);
  let database;

  try {
    database = new DatabaseSync(copy, { readOnly: true });
    database.prepare('SELECT 1 FROM schema_migrations').get();
  } catch (error) {
    throw invalid(
      `${file} is not a backup of Vespiary: ${/** @type {Error} */ (error).message}`,
      undefined,
      error
    );
  } finally {
    database?.close();
  }

  const store = openStore({ driver: 'sqlite', path: copy });

  try {
    await takeOutForeign(store, fresh.triggers);
    await migrate(store);
    await store.tx(() => checkSource(store));
  } catch (error) {
    await store.close();

    throw error;
  }

  return store;
};
