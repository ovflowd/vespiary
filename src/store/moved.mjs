/**
 * What a database that Vespiary moved away from is left with, so that no
 * version of Vespiary starts on it and takes its old rows for the truth.
 */
import { lstatSync, readFileSync } from 'node:fs';

import { writeFileAtomic } from '#core/atomic-write.mjs';
import { isNotFound } from '#core/file-entry.mjs';

import { SQLITE_FILE_MODE } from './constants.mjs';

/** @import { Queryable } from './types.d.ts' */

/** How a note that stands in for a moved SQLite database begins. */
const NOTE_HEAD = 'Vespiary moved this database.';

/** A database with tables in it is at least this long. */
const NOTE_LIMIT = 4096;

/**
 * Leaves a text file where a SQLite database is or was, in one step. Every
 * version of SQLite refuses to open it, so no version of Vespiary makes an
 * empty database there.
 *
 * @param {string} path - Where the database was
 * @param {{ kept: string, to: string }} move - Where the old file is now, and
 * where the data went
 * @returns {Promise<void>}
 */
export const writeMovedNote = async (path, { kept, to }) => {
  await writeFileAtomic(
    path,
    `${NOTE_HEAD}
The data is now in ${to}. The database as it was is kept, encrypted, in ${kept}.
Set the new database in config.yaml (store), or see vespiary store undo.
`,
    { mode: SQLITE_FILE_MODE }
  );
};

/**
 * The note at a path, if that is what is there. A database is longer than a
 * note and is not opened, which would drop SQLite's locks on it.
 *
 * @param {string} path - The database file
 * @returns {string | null} The note
 */
export const readMovedNote = path => {
  try {
    const info = lstatSync(path);

    if (!info.isFile() || info.size >= NOTE_LIMIT) {
      return null;
    }

    const text = readFileSync(path, 'utf8');

    return text.startsWith(NOTE_HEAD) ? text : null;
  } catch (error) {
    if (isNotFound(error)) {
      return null;
    }

    throw error;
  }
};

/**
 * Whether a PostgreSQL store carries the mark.
 *
 * @param {Queryable} db - The database
 * @returns {Promise<boolean>} True once it was moved away from
 */
export const isMarkedMoved = async db => {
  const row = await db.get(
    "SELECT 1 AS found FROM pg_views WHERE schemaname = current_schema() AND viewname = 'schema_migrations'"
  );

  return row !== undefined;
};

/**
 * Marks a PostgreSQL store. Every version of Vespiary reads the list of
 * migrations first, which from now on answers with an error that says why.
 *
 * @param {Queryable} db - A transaction
 * @returns {Promise<void>}
 */
export const markMoved = async db => {
  await db.exec(`
ALTER TABLE schema_migrations RENAME TO schema_migrations_moved;
CREATE FUNCTION vespiary_moved() RETURNS SETOF schema_migrations_moved LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Vespiary moved this database. Set the new one in config.yaml (store), or see vespiary store undo';
END $$;
CREATE VIEW schema_migrations AS SELECT * FROM vespiary_moved();
`);
};

/**
 * Takes the mark off again.
 *
 * @param {Queryable} db - A transaction
 * @returns {Promise<void>}
 */
export const unmarkMoved = async db => {
  await db.exec(`
DROP VIEW schema_migrations;
DROP FUNCTION vespiary_moved();
ALTER TABLE schema_migrations_moved RENAME TO schema_migrations;
`);
};
