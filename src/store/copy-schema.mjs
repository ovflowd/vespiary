import { conflict } from '#core/errors.mjs';

import { DERIVED_TABLES, TABLES } from './copy-tables.mjs';
import { MIGRATIONS } from './migrations/index.mjs';

/** @import { Queryable, Store } from './types.d.ts' */

const COLUMNS_SQL = {
  sqlite: `SELECT m.name AS "table", p.name AS "column" FROM sqlite_master m, pragma_table_info(m.name) p
    WHERE m.type = 'table' AND m.name NOT LIKE 'sqlite_%'`,
  postgres: `SELECT table_name AS "table", column_name AS "column" FROM information_schema.columns
    WHERE table_schema = current_schema()`,
};

/**
 * The tables of a store and their columns.
 *
 * @param {Store} store - The store
 * @returns {Promise<Map<string, string[]>>} Columns by table
 */
export const readColumns = async store => {
  const rows = await store.all(COLUMNS_SQL[store.driver]);
  /** @type {Map<string, string[]>} */
  const tables = new Map();

  for (const row of rows) {
    const columns = tables.get(row.table) ?? [];
    columns.push(row.column);
    tables.set(row.table, columns);
  }

  return tables;
};

/**
 * The number a migration's id starts with.
 *
 * @param {string} id - The id
 * @returns {number} The number
 */
const numberOf = id => Number.parseInt(id, 10);

/**
 * Refuses a database whose migrations are not those of this version: a copy
 * would leave behind what it does not know, or miss what it expects.
 *
 * @param {Queryable} db - The database
 * @returns {Promise<void>}
 */
const assertMigrations = async db => {
  const rows = await db.all('SELECT id FROM schema_migrations');
  const applied = new Set(rows.map(row => String(row.id)));
  const older = MIGRATIONS.some(
    ({ id, previousId, developmentId }) =>
      ![id, previousId, developmentId].some(name => name && applied.has(name))
  );

  if (older) {
    throw conflict(
      'the database is from an older version of Vespiary: start this version once, stop it, then run this again'
    );
  }

  const newest = Math.max(...MIGRATIONS.map(({ id }) => numberOf(id)));

  if ([...applied].some(id => numberOf(id) > newest)) {
    throw conflict(
      'the database is from a newer version of Vespiary: run this with that version'
    );
  }
};

/**
 * Checks that a copy of this database carries all of it.
 *
 * @param {Store} source - The database to copy, inside a transaction
 * @returns {Promise<string[]>} Tables that are not Vespiary's and stay behind
 */
export const checkSource = async source => {
  const found = await readColumns(source);

  if (!found.has('schema_migrations')) {
    throw conflict('this is not a Vespiary database');
  }

  await assertMigrations(source);

  for (const { name, columns } of TABLES) {
    const extra = (found.get(name) ?? []).filter(
      column => !columns.includes(column)
    );

    if (extra.length > 0) {
      throw conflict(
        `the table ${name} has columns that this version does not know, which a copy would lose: ${extra.join(', ')}`
      );
    }
  }

  const known = new Set([...TABLES.map(({ name }) => name), ...DERIVED_TABLES]);

  return [...found.keys()].filter(name => !known.has(name));
};
