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

/** How many events a search on PostgreSQL reads before it asks the index. */
const RECENT_EVENTS = 5000;

/**
 * With this share of a page among them, reading a few times as many fills the
 * page sooner than the index finds every event with the text.
 */
const COMMON_SHARE = 0.1;

/**
 * Where the other filters hide how common a text is, this many of the newest
 * events tell, and it is with more than so many of them. The index would then
 * find a lot of events for the filters to drop.
 */
const SAMPLED_EVENTS = 500;
const COMMON_IN_SAMPLE = 5;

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
 * The condition keeping events that hold a text.
 *
 * @param {Store} store - The store
 * @param {string | undefined} q - The search text
 * @returns {SqlCondition} The condition, or nothing without a text
 */
const textCondition = (store, q) =>
  q
    ? [
        `(type ${like(store)} ? ESCAPE '\\' OR ${jsonText(store, 'data')} ${like(store)} ? ESCAPE '\\')`,
        containing(q),
        containing(q),
      ]
    : null;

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
 * The newest events that meet some conditions.
 *
 * @param {Store} store - The store
 * @param {SqlCondition[]} conditions - The conditions
 * @param {number} limit - How many rows to read
 * @returns {Promise<Row[]>} The rows, newest first
 */
const newest = (store, conditions, limit) => {
  const { where, params } = whereClause(conditions);

  return store.all(
    `SELECT * FROM events ${where} ORDER BY at DESC, id DESC LIMIT ?`,
    [...params, limit]
  );
};

/**
 * Whether many events hold a text, whatever else a search asks for.
 *
 * @param {Store} store - The store
 * @param {string | undefined} q - The text
 * @param {number} until - Where the page starts
 * @returns {Promise<boolean>} True when the index would find a lot of them
 */
const isCommon = async (store, q, until) => {
  const { where, params } = whereClause([textCondition(store, q)]);
  const row = await store.get(
    `SELECT COUNT(*) AS n FROM (
       SELECT type, data FROM events WHERE at <= ? ORDER BY at DESC LIMIT ?
     ) AS sample ${where}`,
    [until, SAMPLED_EVENTS, ...params]
  );

  return Number(row?.n) > COMMON_IN_SAMPLE;
};

/**
 * As `newest`, for a text on PostgreSQL. It cannot tell how many events hold a
 * text, and reads all of them where the index would do, or the index where the
 * newest events would. So those are read first, and more of them for a common
 * text. The index then finds the older events with a rare one. It leaves out
 * the events of requests (migration 103), so they are asked for apart. A common
 * text that other filters left few events of is searched among those.
 *
 * @param {Store} store - The store
 * @param {SqlCondition[]} conditions - The conditions, the text among them
 * @param {{ query: LogQuery, cursor: LogCursor | null, limit: number }} page - The
 * filters, where the page starts and how many rows to read
 * @returns {Promise<Row[]>} The rows, newest first
 */
const searchPostgres = async (store, conditions, { query, cursor, limit }) => {
  /** @type {Row[]} */
  const rows = [];
  const start = cursor?.at ?? Number.MAX_SAFE_INTEGER;
  let until = start;
  let size = RECENT_EVENTS;

  do {
    const oldest = await store.get(
      'SELECT at FROM events WHERE at <= ? ORDER BY at DESC LIMIT 1 OFFSET ?',
      [until, size]
    );
    const recent = await newest(
      store,
      [...conditions, ['at <= ?', until], oldest && ['at >= ?', oldest.at]],
      limit - rows.length
    );
    rows.push(...recent);

    if (
      !oldest ||
      rows.length === limit ||
      Number(oldest.at) <= (query.since ?? 0)
    ) {
      return rows;
    }

    until = Number(oldest.at) - 1;
    size *= 4;
  } while (rows.length >= limit * COMMON_SHARE);

  /** @type {SqlCondition[]} */
  const olderOnly = [...conditions, ['at <= ?', until]];
  const common = await isCommon(store, query.q, start);

  if (common) {
    const left = await newest(store, olderOnly, limit - rows.length);

    return [...rows, ...left];
  }

  const { where, params } = whereClause(olderOnly);
  const older = await store.all(
    `WITH found AS MATERIALIZED (
       SELECT * FROM events ${where} AND subject_kind IS DISTINCT FROM 'request'
       UNION ALL
       SELECT * FROM events ${where} AND subject_kind = 'request'
     )
     SELECT * FROM found ORDER BY at DESC, id DESC LIMIT ?`,
    [...params, ...params, limit - rows.length]
  );

  return [...rows, ...older];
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

  /** @type {SqlCondition[]} */
  const conditions = [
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
    textCondition(store, query.q),
  ];
  const rows = await (query.q && store.driver === 'postgres'
    ? searchPostgres(store, conditions, { query, cursor, limit })
    : newest(store, conditions, limit));

  const entries = rows.map(fromEvent);

  return query.hideChats
    ? entries.map(entry => ({
        ...entry,
        data: withoutChatIdentities(entry.data),
      }))
    : entries;
};
