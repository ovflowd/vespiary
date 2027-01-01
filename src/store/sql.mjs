/** @import { Queryable, SqlValue, Statement, Store } from './types.d.ts' */
/** @import { SqlCondition } from '#services/types.d.ts' */

/** The most an INTEGER column of postgres holds. */
export const INT_MAX = 2 ** 31 - 1;

/**
 * For a number from outside that is stored with something that must not fail,
 * such as the end of a job.
 *
 * @template T
 * @param {T} value - What was sent
 * @returns {T | null} It, or null for a whole number that no INTEGER column holds
 */
export const fitsInteger = value =>
  Number.isInteger(value) && Math.abs(Number(value)) > INT_MAX ? null : value;

const SELECT = /^\s*SELECT\b/i;
const WITH = /^\s*WITH\b/i;
const WRITE = /\b(?:INSERT|UPDATE|DELETE|REPLACE)\b/i;

/**
 * Whether a statement surely only reads. `get` and `all` also run writes that
 * return rows, and a WITH may stand before one.
 *
 * @param {string} sql - The statement
 * @returns {boolean} False when in doubt
 */
export const isRead = sql =>
  SELECT.test(sql) || (WITH.test(sql) && !WRITE.test(sql));

/**
 * Whether a call surely only reads rows: `run` and `exec` never count.
 *
 * @param {Statement} statement - The call
 * @returns {boolean} False when in doubt
 */
export const onlyReads = ({ kind, sql }) =>
  (kind === 'all' || kind === 'get') && isRead(sql);

/**
 * Appended to a SELECT whose row the transaction rewrites from what it read,
 * so a concurrent writer waits instead of being overwritten (SQLite already
 * runs one transaction at a time).
 *
 * @param {Store} store - The store the query runs on
 * @returns {string} ` FOR UPDATE` on postgres, else nothing
 */
export const forUpdate = store =>
  store.driver === 'postgres' ? ' FOR UPDATE' : '';

/**
 * Appended to a SELECT whose row the transaction names in another one, as a
 * foreign key would: whoever removes it with `forUpdate` and then counts its
 * users waits, or this finds it gone. Only inside a transaction, on SQLite too.
 *
 * @param {Store} store - The store the query runs on
 * @returns {string} ` FOR KEY SHARE` on postgres, else nothing
 */
export const forReference = store =>
  store.driver === 'postgres' ? ' FOR KEY SHARE' : '';

/**
 * A `(?, ?, ...)` placeholder list for an `IN` clause.
 *
 * @param {readonly unknown[]} values - The values to bind
 * @returns {string} One placeholder per value, in parentheses
 */
export const sqlList = values => `(${values.map(() => '?').join(', ')})`;

/** Values of a long list one statement takes: SQLite binds 32,766 in all. */
const LIST_STEP = 10_000;

/**
 * Reads the rows of a list that can be longer than one statement takes, a step
 * at a time.
 *
 * @template T, R
 * @param {readonly T[]} values - The values of the `IN` list
 * @param {(part: T[]) => Promise<R[]>} read - Reads the rows of some of them
 * @returns {Promise<R[]>} All rows, those of one step after another
 */
export const readInSteps = async (values, read) => {
  /** @type {R[]} */
  const found = [];

  for (let from = 0; from < values.length; from += LIST_STEP) {
    const rows = await read(values.slice(from, from + LIST_STEP));

    for (const row of rows) {
      found.push(row);
    }
  }

  return found;
};

/**
 * The SET list of an UPDATE, for columns named in code.
 *
 * @param {Record<string, SqlValue>} columns - New values by column
 * @returns {{ set: string, params: SqlValue[] }} The list and its parameters
 */
export const assignments = columns => ({
  set: Object.keys(columns)
    .map(name => `${name} = ?`)
    .join(', '),
  params: Object.values(columns),
});

/**
 * A condition keeping rows whose project is one of `projectIds`: none at all
 * for an empty list, every row when there is no list.
 *
 * @param {string} column - The project id column
 * @param {readonly string[] | null | undefined} projectIds - The projects
 * @returns {SqlCondition} The condition, or nothing to check
 */
export const inProjects = (column, projectIds) => {
  if (!projectIds) {
    return null;
  }

  return projectIds.length > 0
    ? [`${column} IN ${sqlList(projectIds)}`, ...projectIds]
    : ['1 = 0'];
};

/**
 * A condition keeping rows where one of `columns`, which hold lower case
 * text, contains `text`, ignoring case; `%`, `_` and `\` in it match
 * themselves. The database lowers the text; the sqlite store replaces its
 * ASCII-only LOWER with one that folds every letter, as postgres does.
 *
 * @param {readonly string[]} columns - The columns, or expressions, to look in
 * @param {string | undefined} text - The search text
 * @returns {SqlCondition} The condition, or nothing to check for no text
 */
export const lowerTextSearch = (columns, text) => {
  const needle = text?.trim();

  if (!needle) {
    return null;
  }

  const pattern = `%${needle.replaceAll(/[\\%_]/g, '\\$&')}%`;
  const clauses = columns.map(column => `${column} LIKE LOWER(?) ESCAPE '\\'`);

  return [`(${clauses.join(' OR ')})`, ...columns.map(() => pattern)];
};

/**
 * A condition keeping rows where one of `columns` contains `text`, as
 * `lowerTextSearch` matches it, whatever the case of the columns.
 *
 * @param {readonly string[]} columns - The columns, or expressions, to look in
 * @param {string | undefined} text - The search text
 * @returns {SqlCondition} The condition, or nothing to check for no text
 */
export const textSearch = (columns, text) =>
  lowerTextSearch(
    columns.map(column => `LOWER(${column})`),
    text
  );

/**
 * Joins the conditions that apply into a WHERE clause, so optional filters
 * need no bookkeeping.
 *
 * @param {SqlCondition[]} conditions - `[sql, ...params]` entries; falsy
 * entries are left out
 * @returns {{ where: string, params: SqlValue[] }} The clause (empty when no
 * condition applies) and its parameters, in order
 */
export const whereClause = conditions => {
  /** @type {string[]} */
  const clauses = [];
  /** @type {SqlValue[]} */
  const params = [];

  for (const condition of conditions) {
    if (condition) {
      const [sql, ...values] = condition;

      clauses.push(sql);
      params.push(...values);
    }
  }

  return {
    where: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '',
    params,
  };
};

/** Rows one statement of a cleanup deletes. */
const DELETE_STEP = 10_000;

/**
 * Deletes rows by their `id`, a step at a time: a large backlog in one
 * statement runs into the time limit, is undone and only grows.
 *
 * @param {Queryable} store - The store
 * @param {string} table - The table
 * @param {[string, ...SqlValue[]]} condition - Which rows, then the
 * condition's parameters
 * @param {number} [step] - Rows a statement deletes
 * @returns {Promise<number>} How many rows were deleted
 */
export const deleteInSteps = async (
  store,
  table,
  [where, ...params],
  step = DELETE_STEP
) => {
  let total = 0;

  for (;;) {
    const { changes } = await store.run(
      `DELETE FROM ${table} WHERE id IN
       (SELECT id FROM ${table} WHERE ${where} LIMIT ${step})`,
      params
    );
    total += changes;

    if (changes < step) {
      return total;
    }
  }
};
