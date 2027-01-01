/** @import { SqlValue } from './types.d.ts' */

/**
 * An escaped NUL (`\u0000` not preceded by an escaping backslash), which
 * postgres JSONB rejects (22P05).
 */
const JSON_NUL = /(?<!\\)((?:\\\\)*)\\u0000/g;

/**
 * An escaped half of a character, which a text cut in the wrong place leaves
 * and postgres JSONB rejects (22P02). Whole characters are never escaped.
 */
const JSON_HALF = /(?<!\\)((?:\\\\)*)\\ud[89a-f][\da-f]{2}/g;

/**
 * Serializes a value for a JSON column, dropping NUL characters and marking
 * halves of characters as unreadable.
 *
 * @param {unknown} value - The value to store; undefined stores null
 * @returns {string} The JSON text
 */
export const toJson = value =>
  JSON.stringify(value ?? null)
    .replaceAll(JSON_NUL, '$1')
    .replaceAll(JSON_HALF, String.raw`$1\ufffd`);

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
 * A value read from one database as another takes it: PostgreSQL gives JSON
 * columns back as objects.
 *
 * @param {unknown} value - The column
 * @returns {SqlValue} It
 */
export const asColumn = value =>
  value !== null && typeof value === 'object' && !ArrayBuffer.isView(value)
    ? toJson(value)
    : /** @type {SqlValue} */ (value);
