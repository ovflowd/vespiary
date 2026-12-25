/** @import { LogCursor, LogEntry, SqlCondition } from '../types.d.ts' */

/** `at:event:<id>` or `at:audit:<id>`, numbers that fit a safe integer. */
export const CURSOR = /^(\d{1,15}):(?:(event):(\d{1,15})|(audit):(\w{1,64}))$/;

/**
 * Reads a page cursor.
 *
 * @param {string | undefined} cursor - `at:source:id`, as `next` gave it
 * @returns {LogCursor | null} The cursor, null for the first page
 */
export const parseCursor = cursor => {
  const match = CURSOR.exec(cursor ?? '');

  return match
    ? {
        at: Number(match[1]),
        source: match[2] ? 'event' : 'audit',
        id: /** @type {string} */ (match[3] ?? match[5]),
      }
    : null;
};

/**
 * The cursor that continues after an entry.
 *
 * @param {LogEntry} entry - The last entry of a page
 * @returns {string} The cursor
 */
export const cursorOf = entry =>
  `${entry.at}:${entry.source}:${entry.sourceId}`;

/**
 * The condition keeping what sorts after a cursor, newest first and, at the
 * same time, events before audit entries.
 *
 * @param {LogCursor | null} cursor - Where the page starts
 * @param {'event' | 'audit'} source - The table queried
 * @returns {SqlCondition} The condition, or nothing on the first page
 */
export const afterCursor = (cursor, source) => {
  if (!cursor) {
    return null;
  }

  if (cursor.source === source) {
    return [
      '(at < ? OR (at = ? AND id < ?))',
      cursor.at,
      cursor.at,
      source === 'event' ? Number(cursor.id) : cursor.id,
    ];
  }

  return source === 'event' ? ['at < ?', cursor.at] : ['at <= ?', cursor.at];
};

/**
 * Whether an entry sorts before another: newest first, events before audit
 * entries of the same time, then by id, newest first.
 *
 * @param {LogEntry} one - An entry
 * @param {LogEntry} other - Another
 * @returns {number} Negative when `one` comes first
 */
export const newestFirst = (one, other) => {
  if (one.at !== other.at) {
    return other.at - one.at;
  }

  if (one.source !== other.source) {
    return one.source === 'event' ? -1 : 1;
  }

  return one.source === 'event'
    ? Number(other.sourceId) - Number(one.sourceId)
    : other.sourceId.localeCompare(one.sourceId);
};
