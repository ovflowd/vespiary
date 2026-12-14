import { ID_PREFIX } from '#core/constants.mjs';
import { newId } from '#core/ids.mjs';
import { redactDeep } from '#core/logger.mjs';

import {
  bindOperations,
  clampLimit,
  fromJson,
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
  actor: row.actor,
  via: row.via,
  action: row.action,
  target: row.target ?? null,
  data: fromJson(row.data, {}),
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
      entry.actor,
      entry.via,
      entry.action,
      entry.target ?? null,
      toJson(redactDeep(entry.data ?? {})),
    ]
  );

  return id;
};

/**
 * Lists audit entries, newest first.
 *
 * @param {ServiceDeps} deps - The store
 * @param {{ limit?: number, before?: string, action?: string,
 * actor?: string }} [query] - Filters and a page cursor
 * @returns {Promise<AuditEntry[]>} The entries
 */
const list = async ({ store }, query = {}) => {
  const { where, params } = whereClause([
    query.before && ['id < ?', query.before],
    query.action && ['action = ?', query.action],
    query.actor && ['actor = ?', query.actor],
  ]);
  const rows = await store.all(
    `SELECT * FROM audit ${where} ORDER BY id DESC LIMIT ?`,
    [...params, clampLimit(query.limit)]
  );

  return rows.map(toEntry);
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
  bindOperations(deps, { record, list, prune });
