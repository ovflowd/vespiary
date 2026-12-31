import { fromJson } from '#store/columns.mjs';
import { sqlList, whereClause } from '#store/sql.mjs';

import { withoutChatIdentities } from '../chat-identities.mjs';
import {
  CLAIMED_PREFIXES,
  DEFAULT_LEVEL,
  categoryOf,
  levelName,
  prefixesOf,
} from '../log-levels.mjs';
import { escapeLike } from '../utils.mjs';
import { afterCursor } from './cursor.mjs';
import { nameSender, publicEventData } from './redaction.mjs';

/** @import { Row, SqlValue, Store } from '#store/types.d.ts' */
/** @import { LogCategory } from '../log-levels.mjs' */
/** @import { LogCursor, LogEntry, LogQuery, ServiceDeps, SqlCondition } from '../types.d.ts' */

/**
 * A `LIKE` pattern matching text anywhere, its wildcards escaped.
 *
 * @param {string} text - The text
 * @returns {string} The pattern, for `LIKE ? ESCAPE '\'`
 */
export const containing = text => `%${escapeLike(text)}%`;

/**
 * How a store matches text case-blind (SQLite's LIKE already is for ASCII).
 *
 * @param {Store} store - The store
 * @returns {string} The operator
 */
export const like = store => (store.driver === 'postgres' ? 'ILIKE' : 'LIKE');

/**
 * A JSON column as text, in each dialect.
 *
 * @param {Store} store - The store
 * @param {string} column - The column
 * @returns {string} The SQL expression
 */
export const jsonText = (store, column) =>
  store.driver === 'postgres' ? `${column}::text` : column;

/**
 * The condition keeping events of some categories: a type prefix each, and
 * for `system` every type no prefix claims.
 *
 * @param {LogCategory[] | undefined} categories - The categories
 * @returns {SqlCondition} The condition, or nothing without categories
 */
const categoryCondition = categories => {
  if (!categories?.length) {
    return null;
  }

  /** @type {string[]} */
  const clauses = [];
  /** @type {SqlValue[]} */
  const params = [];

  for (const category of categories) {
    const prefixes = prefixesOf(category);

    if (prefixes) {
      clauses.push(...prefixes.map(() => 'type LIKE ?'));
      params.push(...prefixes.map(prefix => `${prefix}%`));
    } else if (category === 'system') {
      clauses.push(
        `NOT (${CLAIMED_PREFIXES.map(() => 'type LIKE ?').join(' OR ')})`
      );
      params.push(...CLAIMED_PREFIXES.map(prefix => `${prefix}%`));
    }
  }

  return clauses.length > 0
    ? [`(${clauses.join(' OR ')})`, ...params]
    : ['1 = 0'];
};

/**
 * The condition keeping events about a project.
 *
 * @param {Store} store - The store
 * @param {string | undefined} projectId - The project
 * @returns {SqlCondition} The condition, or nothing without a project
 */
const projectCondition = (store, projectId) => {
  if (!projectId) {
    return null;
  }

  return [
    store.driver === 'postgres'
      ? "data ->> 'projectId' = ?"
      : "json_extract(data, '$.projectId') = ?",
    projectId,
  ];
};

/**
 * The condition leaving out some event types.
 *
 * @param {readonly string[] | undefined} types - The types
 * @returns {SqlCondition} The condition, or nothing without types
 */
const excludedCondition = types =>
  types?.length ? [`type NOT IN ${sqlList(types)}`, ...types] : null;

/**
 * Maps an `events` row.
 *
 * @param {Row} row - The row
 * @returns {LogEntry} The entry
 */
const fromEvent = row => {
  const level = row.level === null ? DEFAULT_LEVEL : Number(row.level);

  return {
    id: `e${row.id}`,
    source: 'event',
    sourceId: String(row.id),
    at: Number(row.at),
    type: row.type,
    category: categoryOf(row.type),
    level: levelName(level),
    severity: level,
    nodeId: row.node_id,
    subject: row.subject_kind
      ? { kind: row.subject_kind, id: row.subject_id ?? '' }
      : null,
    actor: null,
    data: publicEventData(nameSender(row.type, fromJson(row.data, {}))),
  };
};

/**
 * One page of events, newest first.
 *
 * @param {ServiceDeps} deps - The store
 * @param {LogQuery} query - The filters
 * @param {LogCursor | null} cursor - Where the page starts
 * @param {number} limit - How many rows to read
 * @returns {Promise<LogEntry[]>} The entries
 */
export const readEvents = async ({ store }, query, cursor, limit) => {
  const categories = query.categories?.filter(name => name !== 'admin');

  if (query.categories?.length && !categories?.length) {
    return [];
  }

  const text = query.q ? containing(query.q) : null;
  const { where, params } = whereClause([
    afterCursor(cursor, 'event'),
    query.since !== undefined && ['at >= ?', query.since],
    query.until !== undefined && ['at <= ?', query.until],
    query.nodeId && ['node_id = ?', query.nodeId],
    query.subject && [
      'subject_kind = ? AND subject_id = ?',
      query.subject.kind,
      query.subject.id,
    ],
    query.minLevel !== undefined && [
      `COALESCE(level, ${DEFAULT_LEVEL}) >= ?`,
      query.minLevel,
    ],
    projectCondition(store, query.projectId),
    categoryCondition(categories),
    excludedCondition(query.excludeTypes),
    text && [
      `(type ${like(store)} ? ESCAPE '\\' OR ${jsonText(store, 'data')} ${like(store)} ? ESCAPE '\\')`,
      text,
      text,
    ],
  ]);
  const rows = await store.all(
    `SELECT * FROM events ${where} ORDER BY at DESC, id DESC LIMIT ?`,
    [...params, limit]
  );

  const entries = rows.map(fromEvent);

  return query.hideChats
    ? entries.map(entry => ({
        ...entry,
        data: withoutChatIdentities(entry.data),
      }))
    : entries;
};
