import { ID_PREFIX } from '#core/constants.mjs';
import { conflict, notFound } from '#core/errors.mjs';
import { newId } from '#core/ids.mjs';
import { bindOperations } from '#core/operations.mjs';
import { fromJson, toJson } from '#store/columns.mjs';
import { inProjects, sqlList, whereClause } from '#store/sql.mjs';

import { clampLimit } from './pagination.mjs';

/** @import { Row } from '#store/types.d.ts' */
/**
 * @import {
 *   FileChange,
 *   SourceWrite,
 *   WriteState,
 *   WriteTarget,
 * } from '#sources/types.d.ts'
 */
/** @import { ServiceDeps } from './types.d.ts' */
/** @import { BoundOperations } from './types.d.ts' */

/**
 * Maps a `source_writes` row.
 *
 * @param {Row} row - The row
 * @returns {SourceWrite} The write
 */
const toWrite = row => ({
  id: row.id,
  projectId: row.project_id,
  remoteId: row.remote_id,
  jobId: row.job_id,
  nodeId: row.node_id,
  approvalId: row.approval_id ?? null,
  state: row.state,
  baseCommit: row.base_commit,
  headCommit: row.head_commit,
  target: fromJson(row.target, {}),
  changes: fromJson(row.changes, []),
  skipped: fromJson(row.skipped, []),
  conflicts: fromJson(row.conflicts, []),
  error: row.error ?? null,
  createdAt: Number(row.created_at),
  updatedAt: Number(row.updated_at),
});

/**
 * Appends a `source.updated` event for a write.
 *
 * @param {Pick<ServiceDeps, 'tx'>} deps - The transactor
 * @param {SourceWrite | { id: string, projectId: string, state: string }}
 * write - The write
 * @returns {Promise<void>}
 */
export const changed = async ({ tx }, write) => {
  await tx.append(
    'source.updated',
    { kind: 'source-write', id: write.id },
    { writeId: write.id, projectId: write.projectId, state: write.state }
  );
};

/**
 * Reads a write by id.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} id - The write id
 * @returns {Promise<SourceWrite>} The write
 */
const get = async ({ store }, id) => {
  const row = await store.get('SELECT * FROM source_writes WHERE id = ?', [id]);

  if (!row) {
    throw notFound(`source write ${id} not found`);
  }

  return toWrite(row);
};

/**
 * Records a write waiting for its approval.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {{ projectId: string, remoteId: string, jobId: string, nodeId: string, approvalId: string, baseCommit: string, headCommit: string, target: WriteTarget, changes: FileChange[], skipped: { path: string, reason: string }[] }}
 * input - The write
 * @returns {Promise<SourceWrite>} The write
 */
const create = async (deps, input) => {
  const id = newId(ID_PREFIX.sourceWrite);

  await deps.tx.run(async () => {
    const now = deps.clock.now();

    await deps.store.run(
      `INSERT INTO source_writes (id, project_id, remote_id, job_id, node_id, approval_id, state, base_commit,
         head_commit, target, changes, skipped, conflicts, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, '[]', ?, ?)`,
      [
        id,
        input.projectId,
        input.remoteId,
        input.jobId,
        input.nodeId,
        input.approvalId,
        input.baseCommit,
        input.headCommit,
        toJson(input.target),
        toJson(input.changes),
        toJson(input.skipped),
        now,
        now,
      ]
    );
    await changed(deps, { id, projectId: input.projectId, state: 'pending' });
  });

  return get(deps, id);
};

/**
 * Lists writes, newest first.
 *
 * @param {ServiceDeps} deps - The store
 * @param
 * {{ projectId?: string, projectIds?: readonly string[] | null, nodeId?: string, states?: WriteState[], before?:string, limit?: number }}
 * [query] - Filters, the projects a person may read, and how many at most
 * @returns {Promise<SourceWrite[]>} The writes
 */
const list = async ({ store }, query = {}) => {
  const { where, params } = whereClause([
    query.projectId && ['project_id = ?', query.projectId],
    inProjects('project_id', query.projectIds),
    query.before && ['id < ?', query.before],
    query.nodeId && ['node_id = ?', query.nodeId],
    query.states?.length && [
      `state IN ${sqlList(query.states)}`,
      ...query.states,
    ],
  ]);
  const rows = await store.all(
    `SELECT * FROM source_writes ${where} ORDER BY id DESC LIMIT ?`,
    [...params, clampLimit(query.limit)]
  );

  return rows.map(toWrite);
};

/**
 * Moves a write from one of `from` to `to`, atomically: only one node or
 * sweep can start applying a write.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {string} id - The write id
 * @param {{ from: WriteState[], to: WriteState, conflicts?: string[], error?: string | null, before?: number }}
 * change - The states, what to record, and for `applying` a time the last
 * update must be older than
 * @returns {Promise<SourceWrite>} The write in its new state
 * @throws {VespiaryError} E_CONFLICT when it was in no state of `from`
 */
const transition = async (deps, id, change) => {
  const now = deps.clock.now();
  let write = null;

  await deps.tx.run(async () => {
    const result = await deps.store.run(
      `UPDATE source_writes SET state = ?, conflicts = ?, error = ?, updated_at = ?
       WHERE id = ? AND state IN ${sqlList(change.from)}
       ${change.before === undefined ? '' : 'AND updated_at < ?'}`,
      [
        change.to,
        toJson(change.conflicts ?? []),
        change.error ?? null,
        now,
        id,
        ...change.from,
        ...(change.before === undefined ? [] : [change.before]),
      ]
    );

    if (result.changes === 0) {
      throw conflict(`source write ${id} is not ${change.from.join(' or ')}`);
    }

    write = await get(deps, id);
    await changed(deps, write);
  });

  return /** @type {SourceWrite} */ (/** @type {unknown} */ (write));
};

/**
 * Writes back to file remotes: each waits for its approval, then is applied
 * by the node holding the project's snapshot.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @returns {BoundOperations<{ get: typeof get, create: typeof create, list:
 * typeof list, transition: typeof transition }>} The write-back operations.
 */
export const createSourceWritesService = deps =>
  bindOperations(deps, { get, create, list, transition });
