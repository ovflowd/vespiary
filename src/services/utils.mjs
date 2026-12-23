import { z } from 'zod';

import { VespiaryError } from '#core/errors.mjs';

import {
  DEFAULT_LIST_LIMIT,
  MAX_LIST_LIMIT,
  MAX_PRIORITY,
  MIN_PRIORITY,
} from './constants.mjs';

/** @import { SqlValue, Store } from '#store/types.d.ts' */
/** @import { BoundOperations, SqlCondition } from './types.d.ts' */

/**
 * An escaped NUL (`\u0000` not preceded by an escaping backslash), which
 * postgres JSONB rejects (22P05).
 */
const JSON_NUL = /(?<!\\)((?:\\\\)*)\\u0000/g;

/** Opaque entity ids accepted as exclusive page boundaries. */
export const idCursor = z
  .string()
  .max(100)
  .regex(/^[a-z]+_[a-z0-9]+$/u);

/** Job and request priority: higher goes first. */
export const prioritySchema = z
  .number()
  .int()
  .min(MIN_PRIORITY)
  .max(MAX_PRIORITY);

/**
 * Serializes a value for a JSON column, dropping NUL characters.
 *
 * @param {unknown} value - The value to store; undefined stores null
 * @returns {string} The JSON text
 */
export const toJson = value =>
  JSON.stringify(value ?? null).replaceAll(JSON_NUL, '$1');

/**
 * Reads a JSON column: postgres hands back parsed values, SQLite text.
 *
 * @param {unknown} value - The column value
 * @param {unknown} fallback - What a null or unparsable column reads as
 * @returns {any} The parsed value
 */
export const fromJson = (value, fallback) => {
  if (value === null || value === undefined) {
    return fallback;
  }

  if (typeof value !== 'string') {
    return value;
  }

  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
};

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
 * Stores a boolean as the 0/1 both drivers keep in INTEGER columns.
 *
 * @param {unknown} value - The value to store
 * @returns {0 | 1} 1 for a truthy value
 */
export const toFlag = value => (value ? 1 : 0);

/**
 * Reads a 0/1 flag column.
 *
 * @param {unknown} value - The column value
 * @returns {boolean} True for 1 (or a postgres boolean true)
 */
export const fromFlag = value => value === 1 || value === true || value === '1';

/**
 * Reads a nullable numeric column (postgres BIGINT may arrive as a string).
 *
 * @param {unknown} value - The column value
 * @returns {number | null} The number, or null
 */
export const num = value =>
  value === null || value === undefined ? null : Number(value);

/**
 * Reads a BLOB column as a Buffer.
 *
 * @param {unknown} value - The column value
 * @returns {Buffer} The bytes
 */
export const toBuffer = value =>
  Buffer.isBuffer(value)
    ? value
    : Buffer.from(/** @type {Uint8Array} */ (value));

/**
 * A `(?, ?, ...)` placeholder list for an `IN` clause.
 *
 * @param {readonly unknown[]} values - The values to bind
 * @returns {string} One placeholder per value, in parentheses
 */
export const sqlList = values => `(${values.map(() => '?').join(', ')})`;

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

/** The columns a job search looks in. */
const JOB_SEARCH_COLUMNS = ['title', 'prompt', 'id', 'branch'];

/**
 * A condition keeping rows where one of `columns` contains `text`, ignoring
 * case; `%`, `_` and `\` in it match themselves. Both sides are lowered by
 * the database; the sqlite store replaces its ASCII-only LOWER with one that
 * folds every letter, as postgres does.
 *
 * @param {readonly string[]} columns - The columns, or expressions, to look in
 * @param {string | undefined} text - The search text
 * @returns {SqlCondition} The condition, or nothing to check for no text
 */
export const textSearch = (columns, text) => {
  const needle = text?.trim();

  if (!needle) {
    return null;
  }

  const pattern = `%${needle.replaceAll(/[\\%_]/g, '\\$&')}%`;
  const clauses = columns.map(
    column => `LOWER(${column}) LIKE LOWER(?) ESCAPE '\\'`
  );

  return [`(${clauses.join(' OR ')})`, ...columns.map(() => pattern)];
};

/**
 * A condition keeping jobs whose title, prompt, id or branch contains `text`,
 * as `textSearch` matches it.
 *
 * @param {string | undefined} text - The search text
 * @returns {SqlCondition} The condition, or nothing to check for no text
 */
export const jobSearch = text => textSearch(JOB_SEARCH_COLUMNS, text);

/**
 * A condition keeping rows whose job belongs to one of `projectIds`, as
 * `inProjects` does; a row of no job belongs to no project.
 *
 * @param {string} column - The job id column
 * @param {readonly string[] | null | undefined} projectIds - The projects
 * @returns {SqlCondition} The condition, or nothing to check
 */
export const jobInProjects = (column, projectIds) => {
  if (!projectIds) {
    return null;
  }

  return projectIds.length > 0
    ? [
        `${column} IN (SELECT id FROM jobs WHERE project_id IN ${sqlList(projectIds)})`,
        ...projectIds,
      ]
    : ['1 = 0'];
};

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

/**
 * Parses with zod and throws `E_INVALID` with the issues as details.
 *
 * @template {z.ZodType} S
 * @param {S} schema - The schema
 * @param {unknown} value - The input
 * @param {string} [what] - How the error names the input
 * @returns {z.output<S>} The parsed input
 */
export const parseInput = (schema, value, what = 'input') => {
  const result = schema.safeParse(value);

  if (result.success) {
    return result.data;
  }

  throw new VespiaryError(
    'E_INVALID',
    `invalid ${what}: ${z.prettifyError(result.error)}`,
    {
      details: result.error.issues.map(issue => ({
        path: issue.path.map(String),
        message: issue.message,
        code: issue.code,
      })),
    }
  );
};

/**
 * Bounds a caller's page size.
 *
 * @param {number | undefined} limit - The requested size
 * @param {number} [fallback] - The size when none (or a non-number) was asked
 * @param {number} [max] - The largest size allowed
 * @returns {number} An integer between 1 and `max`
 */
export const clampLimit = (
  limit,
  fallback = DEFAULT_LIST_LIMIT,
  max = MAX_LIST_LIMIT
) => {
  if (limit === undefined || !Number.isFinite(limit)) {
    return fallback;
  }

  return Math.max(1, Math.min(max, Math.floor(limit)));
};

/**
 * Turns module-level operations `(deps, ...args)` into a service object by
 * binding their deps, so each operation stays a small documented function.
 *
 * @template D
 * @template {Record<string, (deps: D, ...args: any[]) => unknown>} O
 * @param {D} deps - What every operation needs
 * @param {O} operations - The operations, by method name
 * @returns {BoundOperations<O>} The service
 */
export const bindOperations = (deps, operations) =>
  /** @type {BoundOperations<O>} */ (
    Object.fromEntries(
      Object.entries(operations).map(([name, operation]) => [
        name,
        operation.bind(null, deps),
      ])
    )
  );
