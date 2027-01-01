/**
 * Copies a whole store into an empty one, from either database into either.
 * Restores, moves and backups of PostgreSQL go through here.
 */
import { conflict } from '#core/errors.mjs';

import {
  COPY_BATCH,
  COPY_PARAMETERS,
  PG_LIFT_LIMITS,
  SNAPSHOT,
  UNLIMITED,
} from './constants.mjs';
import { checkSource } from './copy-schema.mjs';
import { DERIVED_TABLES, SEEDED_TABLES, TABLES } from './copy-tables.mjs';
import { prepareRow, rowName, rowSum } from './copy-values.mjs';
import { migrate } from './migrate.mjs';
import { isMarkedMoved, unmarkMoved } from './moved.mjs';

/** @import { CopyContext, CopyOptions, CopyReport, CopyTable, Row, Store } from './types.d.ts' */

/** Ends a rehearsal by rolling its transaction back. */
class Rehearsed extends Error {}

/**
 * What a row is read as: quoted, as `by` is a column, and JSON from PostgreSQL
 * as text, so that no number or escape in it changes on the way.
 *
 * @param {Store} store - The store read
 * @param {CopyTable} table - The table
 * @returns {string} The select list
 */
const selection = ({ driver }, { columns, json }) =>
  columns
    .map(column =>
      driver === 'postgres' && json.includes(column)
        ? `"${column}"::text AS "${column}"`
        : `"${column}"`
    )
    .join(', ');

/**
 * Reads a table of PostgreSQL through a cursor.
 *
 * @param {Store} store - The store, inside a transaction
 * @param {CopyTable} table - The table
 * @yields {Row[]} Its rows, some at a time
 * @returns {AsyncGenerator<Row[]>} The rows
 */
async function* readCursor(store, table) {
  await store.exec(
    `DECLARE vespiary_copy NO SCROLL CURSOR FOR SELECT ${selection(store, table)} FROM "${table.name}"`
  );

  for (;;) {
    const rows = await store.all(
      `FETCH FORWARD ${COPY_BATCH} FROM vespiary_copy`
    );

    if (rows.length === 0) {
      break;
    }

    yield rows;
  }

  await store.exec('CLOSE vespiary_copy');
}

/**
 * Reads a table of SQLite by its row numbers.
 *
 * @param {Store} store - The store, inside a transaction
 * @param {CopyTable} table - The table
 * @yields {Row[]} Its rows, some at a time
 * @returns {AsyncGenerator<Row[]>} The rows
 */
async function* readByRow(store, table) {
  let from = Number.MIN_SAFE_INTEGER;

  for (;;) {
    const rows = await store.all(
      `SELECT rowid AS copy_row, ${selection(store, table)} FROM "${table.name}" WHERE rowid >= ? ORDER BY rowid LIMIT ${COPY_BATCH}`,
      [from]
    );

    if (rows.length === 0) {
      return;
    }

    from = Number(rows.at(-1)?.copy_row) + 1;

    yield rows;
  }
}

/**
 * @param {Store} store - The store, inside a transaction
 * @param {CopyTable} table - The table
 * @returns {AsyncGenerator<Row[]>} Its rows
 */
const readTable = (store, table) =>
  store.driver === 'postgres'
    ? readCursor(store, table)
    : readByRow(store, table);

/**
 * @param {Store} target - The database written
 * @param {CopyTable} table - The table
 * @param {Row[]} rows - Rows as the target stores them
 * @returns {Promise<void>}
 */
const insert = async (target, { name, columns, later }, rows) => {
  const names = columns.map(column => `"${column}"`).join(', ');
  const places = `(${columns.map(() => '?').join(', ')})`;
  await target.run(
    `INSERT INTO "${name}" (${names}) VALUES ${rows.map(() => places).join(', ')}`,
    rows.flatMap(row =>
      columns.map(column => (column === later ? null : row[column]))
    )
  );
};

/**
 * Inserts rows, and names the one the database refuses.
 *
 * @param {Store} target - The database written, inside a transaction
 * @param {CopyTable} table - The table
 * @param {Row[]} rows - The rows
 * @returns {Promise<void>}
 */
const insertOrName = async (target, table, rows) => {
  await target.exec('SAVEPOINT vespiary_rows');

  try {
    await insert(target, table, rows);
  } catch (error) {
    await target.exec('ROLLBACK TO SAVEPOINT vespiary_rows');

    for (const row of rows) {
      try {
        await insert(target, table, [row]);
      } catch (refused) {
        throw conflict(
          `the new database refused ${rowName(table, row)}: ${/** @type {Error} */ (refused).message}`,
          undefined,
          refused
        );
      }
    }

    throw error;
  }

  await target.exec('RELEASE SAVEPOINT vespiary_rows');
};

/**
 * Copies one table, and sets the references of a table to itself once all of
 * its rows are there.
 *
 * @param {{ source: Store, target: Store, context: CopyContext }} copy - The
 * two databases
 * @param {CopyTable} table - The table
 * @returns {Promise<{ rows: number, sum: string }>} What was copied
 */
const copyTable = async ({ source, target, context }, table) => {
  const sum = rowSum(table);
  const size = Math.min(
    COPY_BATCH,
    Math.floor(COPY_PARAMETERS / table.columns.length)
  );
  const { later } = table;
  /** @type {Row[]} */
  const linked = [];
  let count = 0;

  for await (const read of readTable(source, table)) {
    const rows = read.map(row => prepareRow(table, row, context));

    for (const row of rows) {
      sum.add(row);
    }

    for (let from = 0; from < rows.length; from += size) {
      await insertOrName(target, table, rows.slice(from, from + size));
    }

    if (later) {
      linked.push(...rows.filter(row => row[later] !== null));
    }

    count += rows.length;
  }

  for (const row of linked) {
    await target.run(`UPDATE "${table.name}" SET "${later}" = ? WHERE id = ?`, [
      row[String(later)],
      row.id,
    ]);
  }

  return { rows: count, sum: sum.result() };
};

/**
 * Reads a table back and compares it with what was copied.
 *
 * @param {Store} target - The database written, inside a transaction
 * @param {CopyTable} table - The table
 * @param {string} expected - The sum of the rows copied into it
 * @returns {Promise<void>}
 */
const compare = async (target, table, expected) => {
  const sum = rowSum(table);

  for await (const rows of readTable(target, table)) {
    for (const row of rows) {
      sum.add(row);
    }
  }

  if (sum.result() !== expected) {
    throw conflict(`the table ${table.name} reads differently after the copy`);
  }
};

/**
 * Refuses a target with data of its own.
 *
 * @param {Store} target - The database to write, migrated
 * @returns {Promise<void>}
 */
const assertEmpty = async target => {
  const queries = [
    ...TABLES.filter(({ name }) => !SEEDED_TABLES.includes(name)).map(
      ({ name }) => [name, `SELECT 1 FROM "${name}"`]
    ),
    ['settings', 'SELECT 1 FROM settings WHERE updated_by IS NOT NULL'],
    ['audit_counter', 'SELECT 1 FROM audit_counter WHERE published > 0'],
  ];

  for (const [name, query] of queries) {
    const row = await target.get(`${query} LIMIT 1`);

    if (row) {
      throw conflict(
        `the new database is not empty (its table ${name} has data): give an empty one`
      );
    }
  }
};

/**
 * Stops the triggers that would number and repeat the audit rows again, which
 * are copied as they are.
 *
 * @param {Store} target - The database written, inside a transaction
 * @returns {Promise<() => Promise<void>>} Puts them back
 */
const holdAuditTriggers = async target => {
  if (target.driver === 'postgres') {
    await target.exec('ALTER TABLE audit DISABLE TRIGGER USER');

    return () => target.exec('ALTER TABLE audit ENABLE TRIGGER USER');
  }

  const triggers = await target.all(
    "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'audit'"
  );

  for (const { name } of triggers) {
    await target.exec(`DROP TRIGGER "${name}"`);
  }

  return async () => {
    for (const { sql } of triggers) {
      await target.exec(sql);
    }
  };
};

/**
 * Writes an audit row and takes it back, to see that the triggers work.
 *
 * @param {Store} target - The database written, inside a transaction
 * @returns {Promise<void>}
 */
const tryAuditTriggers = async target => {
  await target.exec('SAVEPOINT vespiary_probe');
  const before = await target.get('SELECT published FROM audit_counter');
  await target.run(
    "INSERT INTO audit (id, at, actor, via, action) VALUES ('copy-probe', 0, 'copy', 'cli', 'account.update')"
  );
  const row = await target.get(
    "SELECT publication FROM audit WHERE id = 'copy-probe'"
  );
  const repeated = await target.get(
    "SELECT 1 AS found FROM installation_history WHERE id = 'copy-probe'"
  );
  await target.exec('ROLLBACK TO SAVEPOINT vespiary_probe');
  await target.exec('RELEASE SAVEPOINT vespiary_probe');

  if (Number(row?.publication) !== Number(before?.published) + 1 || !repeated) {
    throw conflict('the audit triggers of the new database do not work');
  }
};

/**
 * Checks that the triggers built the search index of every job.
 *
 * @param {Store} target - The database written, inside a transaction
 * @returns {Promise<void>}
 */
const checkDerived = async target => {
  const prompts =
    target.driver === 'postgres' ? 'job_prompts' : 'job_prompts_docsize';
  const row = await target.get(
    `SELECT (SELECT COUNT(*) FROM jobs) AS jobs, (SELECT COUNT(job_id) FROM job_search) AS names, (SELECT COUNT(*) FROM ${prompts}) AS prompts`
  );

  if (
    Number(row?.names) !== Number(row?.jobs) ||
    Number(row?.prompts) !== Number(row?.jobs)
  ) {
    throw conflict('the search index of the new database is not complete');
  }
};

/**
 * The highest number a table has given out, also to rows since deleted.
 *
 * @param {Store} source - The database copied, inside a transaction
 * @param {CopyTable} table - The table
 * @returns {Promise<number>} The number, 0 for none
 */
const lastNumber = async (source, { name, serial = 'id' }) => {
  const rows = await source.get(
    `SELECT COALESCE(MAX("${serial}"), 0) AS last FROM "${name}"`
  );
  let given;

  if (source.driver === 'sqlite') {
    const row = await source.get(
      'SELECT seq FROM sqlite_sequence WHERE name = ?',
      [name]
    );
    given = row?.seq;
  } else {
    const sequence = await source.get(
      'SELECT pg_get_serial_sequence(?, ?) AS name',
      [name, serial]
    );
    const row = await source.get(
      `SELECT CASE WHEN is_called THEN last_value ELSE last_value - 1 END AS last FROM ${sequence?.name}`
    );
    given = row?.last;
  }

  return Math.max(Number(given ?? 0), Number(rows?.last ?? 0));
};

/**
 * Lets new rows number on where the source stopped.
 *
 * @param {Store} target - The database written, inside a transaction
 * @param {CopyTable} table - The table
 * @param {number} last - The highest number given out
 * @returns {Promise<void>}
 */
const numberOn = async (target, { name, serial = 'id' }, last) => {
  if (target.driver === 'sqlite') {
    await target.run('DELETE FROM sqlite_sequence WHERE name = ?', [name]);
    await target.run('INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)', [
      name,
      last,
    ]);

    return;
  }

  const sequence = await target.get(
    'SELECT pg_get_serial_sequence(?, ?) AS name',
    [name, serial]
  );
  // Unlike setval, this is taken back with the transaction.
  await target.exec(
    `ALTER SEQUENCE ${sequence?.name} RESTART WITH ${last + 1}`
  );
};

/**
 * Brings the target to this version's schema, empty but for what the copy
 * overwrites.
 *
 * @param {Store} target - The database to write, inside a transaction
 * @param {boolean} replace - Whether its data may be thrown away
 * @returns {Promise<void>}
 */
const prepareTarget = async (target, replace) => {
  if (target.driver === 'postgres') {
    // A migration may run in this transaction, however long that takes.
    await target.exec(PG_LIFT_LIMITS);
    const marked = await isMarkedMoved(target);

    if (marked && replace) {
      await unmarkMoved(target);
    }
  }

  await migrate(target);

  if (!replace) {
    await assertEmpty(target);

    return;
  }

  // Only PostgreSQL is replaced in place: a SQLite copy gets a new file.
  const tables = [...TABLES.map(({ name }) => name), 'job_search'];
  await target.exec(`TRUNCATE ${[...tables, DERIVED_TABLES[1]].join(', ')}`);
};

/**
 * Does the copy inside the target's transaction.
 *
 * @param {Store} source - The database copied, inside a transaction
 * @param {Store} target - The database written, inside a transaction
 * @param {CopyOptions} options - What else to do
 * @returns {Promise<CopyReport>} What was copied
 */
const copyInside = async (source, target, { replace = false, finish }) => {
  const left = await checkSource(source);
  await prepareTarget(target, replace);
  const release = await holdAuditTriggers(target);

  for (const name of SEEDED_TABLES) {
    await target.run(`DELETE FROM ${name}`);
  }

  /** @type {CopyContext} */
  const context = {
    from: source.driver,
    to: target.driver,
    cleaned: new Set(),
  };
  /** @type {Record<string, number>} */
  const rows = {};
  /** @type {[CopyTable, string][]} */
  const sums = [];

  for (const table of TABLES) {
    const copied = await copyTable({ source, target, context }, table);
    rows[table.name] = copied.rows;
    sums.push([table, copied.sum]);
  }

  for (const table of TABLES.filter(({ serial }) => serial)) {
    const last = await lastNumber(source, table);
    await numberOn(target, table, last);
  }

  for (const [table, sum] of sums) {
    await compare(target, table, sum);
  }

  await checkDerived(target);
  await release();
  await tryAuditTriggers(target);
  await finish?.(target);

  return { rows, cleaned: [...context.cleaned], left };
};

/**
 * Copies `source` into `target` in one transaction of the target, which gets
 * this version's schema first: after a failure it is as it was.
 *
 * @param {Store} source - The database to copy. The caller holds a transaction
 * on it, so that all of it is read at one moment.
 * @param {Store} target - An empty database, or one to replace
 * @param {CopyOptions} [options] - `replace` throws away what a PostgreSQL
 * target holds, `rehearse` keeps nothing, `finish` runs before the commit
 * @returns {Promise<CopyReport>} What was copied
 */
export const copyStore = async (source, target, options = {}) => {
  if (!source.inTx()) {
    throw conflict('a copy reads its source inside a transaction');
  }

  /** @type {CopyReport | undefined} */
  let report;

  try {
    await target.tx(async () => {
      report = await copyInside(source, target, options);

      if (options.rehearse) {
        throw new Rehearsed();
      }
    }, UNLIMITED);
  } catch (error) {
    if (!(error instanceof Rehearsed)) {
      throw error;
    }
  }

  return /** @type {CopyReport} */ (report);
};

/**
 * Copies a store as it is at one moment. It connects to the target first: no
 * connection is opened while a transaction holds others up.
 *
 * @param {Store} source - The database to copy
 * @param {Store} target - An empty database, or one to replace
 * @param {CopyOptions} [options] - As for `copyStore`
 * @returns {Promise<CopyReport>} What was copied
 */
export const copySnapshot = async (source, target, options) => {
  await target.get('SELECT 1');

  return source.tx(() => copyStore(source, target, options), SNAPSHOT);
};
