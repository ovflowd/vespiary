import { nameMasked } from '#core/actors.mjs';
import { MAX_REDACT_DEPTH } from '#core/constants.mjs';
import { redactDeep } from '#core/logger.mjs';
import {
  maskDiagnosticBlocks,
  MAX_LOG_TEXT,
  scrubText as scrubDiagnostic,
} from '#core/scrub.mjs';
import { senderText } from '#web/lib/actors.mjs';
import { actionsReading, AUDIT_ACTIONS } from '#web/lib/audit-actions.mjs';
import { redactText } from '#web/lib/redact.mjs';

import {
  CLAIMED_PREFIXES,
  DEFAULT_LEVEL,
  LOG_LEVELS,
  categoryOf,
  levelName,
  prefixesOf,
} from './log-levels.mjs';
import {
  bindOperations,
  clampLimit,
  fromJson,
  sqlList,
  whereClause,
} from './utils.mjs';

/** @import { VespiaryEvent } from '#core/types.d.ts' */
/** @import { Row, SqlValue, Store } from '#store/types.d.ts' */
/** @import { LogCategory } from './log-levels.mjs' */
/**
 * @import {
 *   LogCursor,
 *   LogEntry,
 *   LogQuery,
 *   ServiceDeps,
 *   SqlCondition,
 *   Subject,
 * } from './types.d.ts'
 */

/** The entries one page holds by default, and at most. */
export const LOG_PAGE = 50;
export const MAX_LOG_PAGE = 200;

export { MAX_LOG_TEXT };

/**
 * Clean terminal output before applying the shared diagnostic masks and limit.
 * @param {string} text - Log text
 * @param {number} [max] - Output limit
 * @param {...(string | null | undefined)} secrets - Known credentials
 * @returns {string} Clean log text
 */
export const scrubText = (text, max = MAX_LOG_TEXT, ...secrets) =>
  scrubDiagnostic(redactText(maskDiagnosticBlocks(text)), max, ...secrets);

/** The most items an array of a recorded entry keeps. */
const MAX_LOG_ITEMS = 20;

/** How deep a recorded entry's data may nest. */
const MAX_LOG_DEPTH = 4;

/** The level of the audit actions that are not plain notices. */
const AUDIT_LEVELS = /** @type {Record<string, number>} */ ({
  'auth.login.failed': LOG_LEVELS.warning,
});

/**
 * An actor's prefix and label, after the name a caller may have given itself.
 * An MCP client's label can hold a "via" too, so it is read whole.
 */
const ACTOR = /^(?:(?!token:oauth:)(.*?)( via ))?((?:token|passkey):)(\S.*)$/s;

/**
 * Scrubs the label separately to preserve token and passkey actor prefixes.
 *
 * @param {string} actor - Audit identity, e.g. `CI via token:ops`
 * @returns {string} The identity with its label scrubbed
 */
export const scrubActor = actor => {
  const [, given = '', via = '', prefix = '', label = actor] =
    ACTOR.exec(actor) ?? [];

  return scrubText(given, Infinity) + via + prefix + scrubText(label, Infinity);
};

/**
 * Bounds a value for the log: strings scrubbed and clipped, arrays and depth
 * cut short.
 *
 * @param {unknown} value - The value, redacted already
 * @param {number} [depth] - How deep the recursion already is
 * @param {boolean} [clip] - Limit the size of new log records only
 * @returns {unknown} The bounded copy
 */
const bound = (value, depth = 0, clip = true) => {
  if (typeof value === 'string') {
    return nameMasked(scrubText(value, clip ? MAX_LOG_TEXT : Infinity));
  }

  if (value === null || typeof value !== 'object') {
    return value;
  }

  if (depth >= (clip ? MAX_LOG_DEPTH : MAX_REDACT_DEPTH)) {
    return '[…]';
  }

  if (Array.isArray(value)) {
    return (clip ? value.slice(0, MAX_LOG_ITEMS) : value).map(item =>
      bound(item, depth + 1, clip)
    );
  }

  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      bound(item, depth + 1, clip),
    ])
  );
};

/** The fields in which Vespiary records who did or asked for something. */
const ACTOR_FIELDS = ['by', 'actor', 'requestedBy'];

/**
 * Puts the actors back into a masked copy: `token:<label>` names a token,
 * while the same characters in free text could be the token itself. Only
 * Vespiary fills these fields, so what a caller nests deeper stays masked.
 *
 * @template {Record<string, unknown>} T
 * @param {T} clean - The masked copy, changed in place
 * @param {Record<string, unknown>} data - The original
 * @returns {T} The copy
 */
export const keepActors = (clean, data) => {
  for (const field of ACTOR_FIELDS) {
    const actor = data[field];

    if (typeof actor === 'string') {
      Object.assign(clean, { [field]: scrubActor(actor) });
    }
  }

  return clean;
};

/**
 * Data safe to keep in the log: secrets under credential-like keys masked,
 * credentials in URLs removed, strings and lists clipped.
 *
 * @param {Record<string, unknown>} data - The data
 * @returns {Record<string, unknown>} The safe copy
 */
export const safeLogData = data =>
  keepActors(
    /** @type {Record<string, unknown>} */ (bound(redactDeep(data))),
    data
  );

/**
 * Scrubs existing events without truncating lists used for project filtering.
 *
 * @param {Record<string, unknown>} data - Stored or live data
 * @returns {Record<string, unknown>} Safe fields
 */
export const publicEventData = data =>
  keepActors(
    /** @type {Record<string, unknown>} */ (bound(redactDeep(data), 0, false)),
    data
  );

/**
 * Words who sent a request. Older rows still hold the recorded actor, which
 * masking would hide.
 *
 * @param {string} type - Event name
 * @param {Record<string, unknown>} data - Event payload
 * @returns {Record<string, unknown>} The payload with its sender in words
 */
const nameSender = (type, data) =>
  type === 'request.posted' && typeof data.from === 'string'
    ? { ...data, from: scrubText(senderText(data.from), Infinity) }
    : data;

/**
 * Protects free text on the event bus and when replaying old rows.
 *
 * @param {string} type - Event name
 * @param {Record<string, unknown>} data - Event payload
 * @returns {Record<string, unknown>} The payload for delivery
 */
export const deliveryData = (type, data) =>
  [
    'job.progress',
    'alert',
    'job.failed',
    'job.requeued',
    'job.parked',
  ].includes(type)
    ? publicEventData(data)
    : nameSender(type, data);

/**
 * Records an event written for the log alone (a tunnel going down, a janitor
 * pass, a daemon error), its data made safe first.
 *
 * @param {ServiceDeps} deps - The transactor
 * @param {string} type - The event type
 * @param {{ subject?: Subject | null, data?: Record<string, unknown> }}
 * [options] - What it is about, and its data
 * @returns {Promise<VespiaryEvent>} The event
 */
const record = ({ tx }, type, options = {}) =>
  tx.append(type, options.subject ?? null, safeLogData(options.data ?? {}));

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
 * A `LIKE` pattern matching text anywhere, its wildcards escaped.
 *
 * @param {string} text - The text
 * @returns {string} The pattern, for `LIKE ? ESCAPE '\'`
 */
const containing = text => `%${text.replaceAll(/[\\%_]/g, '\\$&')}%`;

/**
 * How a store matches text case-blind (SQLite's LIKE already is for ASCII).
 *
 * @param {Store} store - The store
 * @returns {string} The operator
 */
const like = store => (store.driver === 'postgres' ? 'ILIKE' : 'LIKE');

/**
 * A JSON column as text, in each dialect.
 *
 * @param {Store} store - The store
 * @param {string} column - The column
 * @returns {string} The SQL expression
 */
const jsonText = (store, column) =>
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
 * The condition keeping what sorts after a cursor, newest first and, at the
 * same time, events before audit entries.
 *
 * @param {LogCursor | null} cursor - Where the page starts
 * @param {'event' | 'audit'} source - The table queried
 * @returns {SqlCondition} The condition, or nothing on the first page
 */
const afterCursor = (cursor, source) => {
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
 * Maps an `audit` row.
 *
 * @param {Row} row - The row
 * @returns {LogEntry} The entry
 */
const fromAudit = row => {
  const level = AUDIT_LEVELS[row.action] ?? LOG_LEVELS.notice;

  return {
    id: `a${row.id}`,
    source: 'audit',
    sourceId: row.id,
    at: Number(row.at),
    type: scrubText(row.action, Infinity),
    category: 'admin',
    level: levelName(level),
    severity: level,
    nodeId: null,
    subject: row.target ? { kind: 'target', id: scrubText(row.target) } : null,
    actor: {
      name: scrubActor(row.actor),
      ...(row.actor_person_id && { personId: row.actor_person_id }),
      via: scrubText(row.via, Infinity),
    },
    data: publicEventData(fromJson(row.data, {})),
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
const readEvents = async ({ store }, query, cursor, limit) => {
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

  return rows.map(fromEvent);
};

/**
 * The audit actions at or above a level, or null when every action is.
 *
 * @param {number | undefined} minLevel - The lowest level shown
 * @returns {string[] | null} The actions
 */
const auditActionsFrom = minLevel =>
  minLevel === undefined || minLevel <= LOG_LEVELS.notice
    ? null
    : Object.keys(AUDIT_LEVELS).filter(
        action => /** @type {number} */ (AUDIT_LEVELS[action]) >= minLevel
      );

/**
 * Audit entries that hold a text, or whose action the dashboard words with it.
 *
 * @param {ServiceDeps['store']} store - The store
 * @param {string} q - The search text
 * @returns {SqlCondition} The condition
 */
const auditText = (store, q) => {
  const text = containing(q);
  const columns = ['action', 'actor', 'target', jsonText(store, 'data')];
  const named = actionsReading(q);
  const clauses = columns.map(
    column => `${column} ${like(store)} ? ESCAPE '\\'`
  );
  if (named.length) {
    clauses.push(`action IN ${sqlList(named)}`);
  }

  return [`(${clauses.join(' OR ')})`, ...columns.map(() => text), ...named];
};

/**
 * One page of audit entries, newest first, or none when the query leaves
 * them out: they are no events, so a node, subject or project filter does.
 *
 * @param {ServiceDeps} deps - The store
 * @param {LogQuery} query - The filters
 * @param {LogCursor | null} cursor - Where the page starts
 * @param {number} limit - How many rows to read
 * @returns {Promise<LogEntry[]>} The entries
 */
const readAudit = async ({ store }, query, cursor, limit) => {
  const actions = auditActionsFrom(query.minLevel);

  if (
    !query.includeAudit ||
    (query.categories?.length && !query.categories.includes('admin')) ||
    query.nodeId ||
    query.subject ||
    query.projectId ||
    actions?.length === 0
  ) {
    return [];
  }

  const { where, params } = whereClause([
    afterCursor(cursor, 'audit'),
    query.since !== undefined && ['at >= ?', query.since],
    query.until !== undefined && ['at <= ?', query.until],
    actions && [`action IN (${actions.map(() => '?').join(', ')})`, ...actions],
    query.q ? auditText(store, query.q) : null,
  ]);
  const rows = await store.all(
    `SELECT * FROM audit ${where} ORDER BY at DESC, id DESC LIMIT ?`,
    [...params, limit]
  );

  return rows.map(fromAudit);
};

/**
 * Whether an entry sorts before another: newest first, events before audit
 * entries of the same time, then by id, newest first.
 *
 * @param {LogEntry} one - An entry
 * @param {LogEntry} other - Another
 * @returns {number} Negative when `one` comes first
 */
const newestFirst = (one, other) => {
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

/**
 * One page of the log: events and, with `includeAudit`, audit entries,
 * merged newest first.
 *
 * @param {ServiceDeps} deps - The store
 * @param {LogQuery} [query] - Filters, the page size and its cursor
 * @returns {Promise<{ entries: LogEntry[], next: string | null }>} The
 * entries, and the cursor of the next page when there is one
 */
const list = async (deps, query = {}) => {
  const limit = clampLimit(query.limit, LOG_PAGE, MAX_LOG_PAGE);
  let cursor = parseCursor(query.before);
  const text = query.q?.toLowerCase();
  const batch = text ? MAX_LOG_PAGE : limit + 1;
  /** @type {LogEntry[]} */
  const entries = [];

  // A raw match inside a secret must not produce an entry or a next cursor.
  for (;;) {
    const events = await readEvents(deps, query, cursor, batch);
    const audit = await readAudit(deps, query, cursor, batch);
    const merged = [...events, ...audit].toSorted(newestFirst);
    const page = merged.slice(0, batch);
    for (const entry of page) {
      if (
        text &&
        ![
          entry.type,
          JSON.stringify(entry.data),
          entry.actor?.name,
          ...(entry.source === 'audit'
            ? [entry.subject?.id, AUDIT_ACTIONS.get(entry.type)]
            : []),
        ].some(field => field?.toLowerCase().includes(text))
      ) {
        continue;
      }
      const last = entries.at(-1);
      if (last && entries.length === limit) {
        return { entries, next: cursorOf(last) };
      }
      entries.push(entry);
    }
    const last = page.at(-1);
    if (!last || page.length < batch) {
      return { entries, next: null };
    }
    cursor = parseCursor(cursorOf(last));
  }
};

/**
 * The log: events and audit entries read as one list, and events written
 * for it alone.
 *
 * @param {ServiceDeps} deps - The store and transactor
 * @returns The logs service
 */
export const createLogsService = deps => bindOperations(deps, { list, record });
