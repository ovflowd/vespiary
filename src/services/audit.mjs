import { ID_PREFIX } from '#core/constants.mjs';
import { newId } from '#core/ids.mjs';

import { publicEventData, scrubActor, scrubText } from './logs.mjs';
import {
  bindOperations,
  clampLimit,
  fromJson,
  textSearch,
  toJson,
  whereClause,
} from './utils.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { AuditEntry, AuditService, ServiceDeps } from './types.d.ts' */

/**
 * Maps an `audit` row.
 *
 * @param {Row} row - The row
 * @returns {AuditEntry} The entry
 */
const toEntry = row => ({
  id: row.id,
  at: Number(row.at),
  actor: scrubActor(row.actor),
  via: scrubText(row.via, Infinity),
  action: scrubText(row.action, Infinity),
  target: row.target ? scrubText(row.target, Infinity) : (row.target ?? null),
  data: publicEventData(fromJson(row.data, {})),
});

/**
 * Records an administrative action. `data` passes through the redactor:
 * anything under a key that looks like a credential is masked.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {{ actor: string, via: string, action: string,
 * target?: string | null, data?: unknown }} entry - Who did what, through
 * which surface, to what
 * @returns {Promise<string>} The entry's id
 */
const record = async ({ store, clock }, entry) => {
  const id = newId(ID_PREFIX.audit);

  await store.run(
    'INSERT INTO audit (id, at, actor, via, action, target, data) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [
      id,
      clock.now(),
      scrubActor(entry.actor),
      scrubText(entry.via, Infinity),
      scrubText(entry.action, Infinity),
      entry.target ? scrubText(entry.target, Infinity) : (entry.target ?? null),
      toJson(
        publicEventData(
          /** @type {Record<string,unknown>} */ (entry.data ?? {})
        )
      ),
    ]
  );

  return id;
};

const integrationWhere = `(action IN ('updates.applied','login-tool.install','models.pull','models.finished','models.remove')
 OR action LIKE 'account.%' OR action LIKE 'runner.pool.%'
 OR action LIKE 'source.remote.%' OR action LIKE 'git.account.%'
 OR action LIKE 'messaging.channel.%' OR action IN ('mcp-server.save','mcp-server.install','mcp-server.remove','mcp-server.scope','mcp-server.failure'))`;

/**
 * Lists audit entries, newest first.
 *
 * @param {ServiceDeps} deps - The store
 * @param {{ limit?: number, before?: string, area?:'integrations', action?: string,
 * actor?: string, search?: string, since?: string, until?: string }} [query] - Filters and a page cursor
 * @returns {Promise<{entries: AuditEntry[], next: string | null}>} The entries
 */
const page = async ({ store }, query = {}) => {
  const limit = clampLimit(query.limit);
  const { where, params } = whereClause([
    query.area === 'integrations' && [integrationWhere],
    textSearch(['actor', 'action', 'target'], query.search),
    query.since && ['at >= ?', Date.parse(query.since)],
    query.until && ['at <= ?', Date.parse(`${query.until}T23:59:59.999Z`)],
    query.before && ['id < ?', query.before],
    query.action && ['action = ?', query.action],
    query.actor && ['actor = ?', query.actor],
  ]);
  const rows = await store.all(
    `SELECT * FROM audit ${where} ORDER BY id DESC LIMIT ?`,
    [...params, limit + 1]
  );

  const entries = rows.slice(0, limit).map(toEntry);
  return {
    entries,
    next: rows.length > limit ? (entries.at(-1)?.id ?? null) : null,
  };
};

/**
 * Reads just the entries for callers that do not need a cursor.
 * @param {ServiceDeps} deps - The store
 * @param {Parameters<typeof page>[1]} [query] - Filters
 * @returns {Promise<AuditEntry[]>} Matching entries
 */
const list = async (deps, query) => {
  const result = await page(deps, query);
  return result.entries;
};

/**
 * Deletes entries recorded before a time.
 *
 * @param {ServiceDeps} deps - The store
 * @param {number} olderThan - The cut-off, in ms since the epoch
 * @returns {Promise<number>} How many entries were deleted
 */
const prune = async ({ store }, olderThan) => {
  const result = await store.run('DELETE FROM audit WHERE at < ?', [olderThan]);

  return result.changes;
};

/**
 * The audit log of administrative actions.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @returns The audit service
 */
export const createAuditService = deps =>
  bindOperations(deps, { record, list, page, prune });
