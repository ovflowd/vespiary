import { fromJson } from '#store/columns.mjs';
import { sqlList, whereClause } from '#store/sql.mjs';
import { actionsReading } from '#web/lib/audit-actions.mjs';

import { auditWithoutChatIdentities } from '../chat-identities.mjs';
import { LOG_LEVELS, levelName } from '../log-levels.mjs';
import { afterCursor } from './cursor.mjs';
import { containing, jsonText, like } from './query.mjs';
import { publicEventData, scrubActor, scrubText } from './redaction.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { LogCursor, LogEntry, LogQuery, ServiceDeps, SqlCondition } from '../types.d.ts' */

/** The level of the audit actions that are not plain notices. */
const AUDIT_LEVELS = /** @type {Record<string, number>} */ ({
  'auth.login.failed': LOG_LEVELS.warning,
});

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
export const readAudit = async ({ store }, query, cursor, limit) => {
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

  const entries = rows.map(fromAudit);

  return query.hideChats
    ? entries.map(entry => ({
        ...entry,
        data: auditWithoutChatIdentities(entry.type, entry.data),
      }))
    : entries;
};
