import { createHash } from 'node:crypto';

import { conflict } from '#core/errors.mjs';

/** @import { CopyContext, CopyTable, Row } from './types.d.ts' */

/** What JSON text holds when it may have a NUL or half a character. */
const ODD_ESCAPE = /\\u(?:0000|d[89a-f])/i;

/** How much of a row's hash is added up. */
const SUM_BITS = 128;

/**
 * A parsed JSON value with what PostgreSQL refuses taken out of its texts.
 *
 * @param {any} value - The value
 * @returns {any} The same value without NUL and half characters
 */
const clean = value => {
  if (typeof value === 'string') {
    return value.toWellFormed().replaceAll('\0', '');
  }

  if (Array.isArray(value)) {
    return value.map(clean);
  }

  if (value === null || typeof value !== 'object') {
    return value;
  }

  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [clean(key), clean(item)])
  );
};

/**
 * JSON text as the other database takes it.
 *
 * @param {string} text - The stored text
 * @param {CopyContext} context - The two databases
 * @returns {string | null} The text to store, or null when it is not JSON
 */
const jsonText = (text, { from, to }) => {
  // PostgreSQL writes JSON with spaces, Vespiary without.
  if (from === 'postgres') {
    return to === 'sqlite' ? JSON.stringify(JSON.parse(text)) : text;
  }

  if (to === 'sqlite') {
    return text;
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }

  if (!ODD_ESCAPE.test(text)) {
    return text;
  }

  const cleaned = JSON.stringify(clean(parsed));

  return cleaned === JSON.stringify(parsed) ? text : cleaned;
};

/**
 * Whether a column must reach the other database exactly as it is.
 *
 * @param {CopyTable} table - The table
 * @param {string} column - Its column
 * @returns {boolean} True for hashes, tokens, sealed values and the audit log
 */
const isStrict = ({ strict }, column) =>
  strict === true || strict.includes(column);

/**
 * How a message names a row, without anything secret.
 *
 * @param {CopyTable} table - The table
 * @param {Row} row - The row
 * @returns {string} The table, and the row's id where it has one
 */
export const rowName = ({ name, columns }, row) =>
  columns.includes('id') ? `${name} ${row.id}` : name;

/**
 * One value as the target stores it.
 *
 * @param {CopyTable} table - The table
 * @param {string} column - The column
 * @param {{ row: Row, context: CopyContext }} at - The row, and the copy
 * @returns {unknown} The value
 */
const prepareValue = (table, column, { row, context }) => {
  const value = row[column];

  if (typeof value !== 'string') {
    return value;
  }

  const json = table.json.includes(column);
  /** @type {string | null} */
  let next = value;
  if (json) {
    next = jsonText(value, context);
  } else if (context.to === 'postgres') {
    next = value.replaceAll('\0', '');
  }

  if (next === null) {
    throw conflict(`${rowName(table, row)}: ${column} is not JSON`);
  }

  // Compact JSON of the same value is not a change.
  if (next === value || (json && context.from === 'postgres')) {
    return next;
  }

  if (isStrict(table, column)) {
    throw conflict(
      `${rowName(table, row)}: ${column} holds a NUL or half a character, which PostgreSQL cannot store and which must not be changed`
    );
  }

  context.cleaned.add(`${rowName(table, row)} ${column}`);

  return next;
};

/**
 * A row as the target stores it.
 *
 * @param {CopyTable} table - The table
 * @param {Row} row - The row as read from the source
 * @param {CopyContext} context - The two databases, and what was cleaned
 * @returns {Row} The row
 * @throws {Error} For a value that the target cannot take unchanged
 */
export const prepareRow = (table, row, context) =>
  Object.fromEntries(
    table.columns.map(column => [
      column,
      prepareValue(table, column, { row, context }),
    ])
  );

/**
 * A parsed JSON value with its keys in one order, so two databases compare
 * equal.
 *
 * @param {any} value - The value
 * @returns {any} The value with sorted keys
 */
const sorted = value => {
  if (Array.isArray(value)) {
    return value.map(sorted);
  }

  if (value === null || typeof value !== 'object') {
    return value;
  }

  return Object.fromEntries(
    Object.keys(value)
      .toSorted()
      .map(key => [key, sorted(value[key])])
  );
};

/**
 * A value in the form both databases give it.
 *
 * @param {unknown} value - The value
 * @param {boolean} json - Whether it is JSON text
 * @returns {unknown} A value that JSON can write
 */
const canonical = (value, json) => {
  if (value instanceof Uint8Array) {
    return { bytes: Buffer.from(value).toString('hex') };
  }

  if (!json || typeof value !== 'string') {
    return value;
  }

  try {
    return sorted(JSON.parse(value));
  } catch {
    return value;
  }
};

/**
 * A count and a sum of the rows of a table, the same in any order.
 *
 * @param {CopyTable} table - The table
 * @returns {{ add: (row: Row) => void, result: () => string }} Takes rows, and
 * gives what two copies of the table share
 */
export const rowSum = ({ columns, json }) => {
  let count = 0;
  let sum = 0n;

  return {
    /**
     * Adds one row.
     *
     * @param {Row} row - The row
     * @returns {void}
     */
    add(row) {
      const values = columns.map(column =>
        canonical(row[column], json.includes(column))
      );
      const digest = createHash('sha256')
        .update(JSON.stringify(values))
        .digest('hex');
      count += 1;
      sum = BigInt.asUintN(
        SUM_BITS,
        sum + BigInt(`0x${digest.slice(0, SUM_BITS / 4)}`)
      );
    },

    /**
     * What the rows added up to.
     *
     * @returns {string} The count and the sum
     */
    result: () => `${count} rows ${sum}`,
  };
};
