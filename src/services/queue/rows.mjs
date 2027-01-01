import { conflict, notFound } from '#core/errors.mjs';
import { fromJson } from '#store/columns.mjs';
import { forUpdate, sqlList } from '#store/sql.mjs';

import {
  ACTIVE_STATES,
  ACTIVE_STATES_SQL,
  NO_OPEN_WAIT,
  RANK_STEP,
} from '../constants.mjs';
import { toJob, toLeasedJob } from '../job-model.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { Job, LeasedJob, ServiceDeps, Subject, QueueDeps } from '../types.d.ts' */

/**
 * The event subject of a job.
 *
 * @param {Row} row - The job's row
 * @returns {Subject} The subject
 */
export const jobSubject = row => ({ kind: 'job', id: row.id });

/**
 * Rejects a caller whose token no longer holds the job's lease.
 *
 * @param {Row} row - The job's row
 * @param {string} token - The caller's lease token
 * @returns {void}
 */
export const assertHolder = (row, token) => {
  if (row.lease_token !== token || !ACTIVE_STATES.includes(row.state)) {
    throw conflict(
      `job ${row.id} is not leased with this token (state ${row.state})`
    );
  }
};

/**
 * Looks up a job and locks it on Postgres when present.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} id - The job id
 * @returns {Promise<Row | undefined>} The row
 */
export const findLockedJob = ({ store }, id) =>
  store.get(`SELECT * FROM jobs WHERE id = ?${forUpdate(store)}`, [id]);

/**
 * Requires a job's row, locking it on Postgres.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} id - The job id
 * @returns {Promise<Row>} The row
 */
export const lockJob = async (deps, id) => {
  const row = await findLockedJob(deps, id);

  if (!row) {
    throw notFound(`job ${id} not found`);
  }

  return row;
};

/**
 * Requires a job's row, locking it FOR UPDATE after those that its review loop
 * locks before it: the first work, the work under review, then the review.
 * For whoever goes on to change the loop.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} id - The job id
 * @returns {Promise<Row>} The row
 */
export const lockSeriesJob = async (deps, id) => {
  const member = await deps.store.get(
    `SELECT COALESCE(job.review_root, work.review_root, work.id) AS root, work.id AS work
     FROM jobs job LEFT JOIN jobs work ON work.id = job.parent_id AND job.kind = 'review'
     WHERE job.id = ?`,
    [id]
  );

  for (const before of new Set([member?.root, member?.work])) {
    if (before) {
      await findLockedJob(deps, before);
    }
  }

  return lockJob(deps, id);
};

/**
 * Keeps a job's project from being removed until the transaction ends, and
 * refuses when it is gone. Safe beside `projects.remove`, which locks the row
 * FOR UPDATE before it counts the jobs. FOR UPDATE here too and at once:
 * `prepareSpawn` takes the same lock, which a shared one could not be raised
 * to. Locked after the job rows, so queueing and resuming use one order.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} id - The project id
 * @returns {Promise<void>}
 */
export const lockProject = async ({ store }, id) => {
  const row = await store.get(
    `SELECT id FROM projects WHERE id = ?${forUpdate(store)}`,
    [id]
  );

  if (!row) {
    throw notFound(`project ${id} not found`);
  }
};

/**
 * Locks several projects FOR UPDATE, by id. Those that are gone are left out.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string[]} ids - The project ids
 * @returns {Promise<void>}
 */
export const lockProjects = async ({ store }, ids) => {
  await store.all(
    `SELECT id FROM projects WHERE id IN ${sqlList(ids)} ORDER BY id${forUpdate(store)}`,
    ids
  );
};

/**
 * Ends the agent tokens of a job in the transaction that ends its lease.
 *
 * @param {ServiceDeps} deps - The store, transactor and event bus
 * @param {string} id - The job id
 * @returns {Promise<void>}
 */
export const revokeJobTokens = async ({ store, tx, events }, id) => {
  const { changes } = await store.run(
    'UPDATE api_tokens SET revoked = 1 WHERE scope = ? AND revoked = 0',
    [`job:${id}`]
  );
  if (changes > 0) {
    // Open connections check again, so only once the revocation is visible.
    tx.onCommit(() => events.revoke(`scope:job:${id}`));
    await tx.changed('token');
  }
};

/**
 * Reads a job after a change, inside its transaction: once that is saved,
 * nothing may fail any more and have the caller do it again.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} id - The job id
 * @returns {Promise<Job>} The job
 */
export const reload = async ({ store }, id) => {
  const row = await store.get('SELECT * FROM jobs WHERE id = ?', [id]);

  return toJob(/** @type {Row} */ (row));
};

/**
 * The rank that puts a job last among the queued jobs of a priority.
 *
 * @param {ServiceDeps} deps - The store
 * @param {number} priority - The priority
 * @returns {Promise<number>} The rank
 */
export const endRank = async ({ store }, priority) => {
  const row = await store.get(
    "SELECT MAX(rank) AS r FROM jobs WHERE state = 'queued' AND priority = ?",
    [priority]
  );

  if (row?.r === null || row?.r === undefined) {
    return RANK_STEP;
  }

  return Number(row.r) + RANK_STEP;
};

/**
 * Spreads the ranks of a priority's queued jobs evenly again, once
 * repeated moves left no room between two of them. In a transaction of its own
 * that locks all of them, or none: it never waits for a job while it holds
 * others, as a lease or a cleared queue may hold that one and want these.
 *
 * @param {ServiceDeps} deps - The store
 * @param {number} priority - The priority
 * @returns {Promise<boolean>} Whether it did, which is not while somebody else
 * holds one of the jobs
 */
export const renumber = async ({ store }, priority) => {
  const queued = "FROM jobs WHERE state = 'queued' AND priority = ?";

  if (store.driver === 'postgres') {
    const held = await store.all(`SELECT id ${queued} FOR UPDATE SKIP LOCKED`, [
      priority,
    ]);
    const all = await store.get(`SELECT COUNT(*) AS n ${queued}`, [priority]);

    if (Number(all?.n) !== held.length) {
      return false;
    }
  }

  const rows = await store.all(
    `SELECT id ${queued} ORDER BY rank ASC, created_at ASC, id ASC`,
    [priority]
  );

  for (const [index, row] of rows.entries()) {
    await store.run('UPDATE jobs SET rank = ? WHERE id = ?', [
      (index + 1) * RANK_STEP,
      row.id,
    ]);
  }

  return true;
};

/**
 * The queued jobs in scheduling order.
 *
 * @param {ServiceDeps} deps - The store
 * @returns {Promise<Row[]>} Their ids, kinds, projects, priorities and ranks
 */
export const queuedOrder = ({ store }) =>
  store.all(
    "SELECT id, kind, project_id, priority, rank FROM jobs WHERE state = 'queued' ORDER BY priority DESC, rank ASC, created_at ASC,id ASC"
  );

/**
 * A job's metadata when it is queued again: no park reason, and base rechecks
 * count from zero like its attempts. The retries tell its failures apart. Those
 * of the review loop do not count, as it reports by itself when it gives up,
 * and lost connections go on counting, so that its retries do not multiply.
 *
 * @param {Row} row - The job's row
 * @param {string} [by] - Who queues it
 * @returns {Record<string, unknown>} The metadata
 */
export const unparkedMetadata = (row, by) => {
  const {
    parkReason: _parkReason,
    retryOffered: _retryOffered,
    retryingParked: _retryingParked,
    parkedUsageLimit: _parkedUsageLimit,
    agentHold: _agentHold,
    baseRequeues: _baseRequeues,
    cancelled: _cancelled,
    ...kept
  } = fromJson(row.metadata, {});
  if (by === 'review-autopilot') {
    return kept;
  }
  const { lostOn: _lostOn, ...metadata } = kept;

  return { ...metadata, retries: (metadata.retries ?? 0) + 1 };
};

/**
 * Reject a stale candidate if another node claimed it or its provider changed.
 * @param {QueueDeps} deps - Services
 * @param {Row} row - Candidate
 * @param {{nodeId:string,token:string,now:number,memoryEstimate?:number,memoryCeiling?:number}} lease - Lease details
 * @returns {Promise<boolean>} True when claimed
 */
export const claim = async (
  { store, leaseTtlMs },
  row,
  { nodeId, token, now, memoryEstimate, memoryCeiling }
) => {
  const result = await store.run(
    `UPDATE jobs SET state = 'leased', memory_estimate = ?, memory_ceiling = ?, failure_kind = NULL, model = ?, effort = ?, lease_node = ?, lease_token = ?, lease_expires_at = ?, updated_at = ?
     WHERE id = ? AND state = 'queued' AND provider = ? AND updated_at = ? AND ${NO_OPEN_WAIT}`,
    [
      memoryEstimate ?? null,
      memoryCeiling ?? null,
      row.model,
      row.effort,
      nodeId,
      token,
      now + leaseTtlMs,
      now,
      row.id,
      row.provider,
      row.updated_at,
    ]
  );
  return result.changes === 1;
};

/**
 * In-process (executor reattach): a node's leased and running jobs with
 * their lease tokens.
 *
 * @param {QueueDeps} deps - The store
 * @param {string} nodeId - The node id
 * @returns {Promise<LeasedJob[]>} The jobs, oldest first
 */
export const leasedBy = async ({ store }, nodeId) => {
  const rows = await store.all(
    `SELECT * FROM jobs WHERE lease_node = ? AND state IN ${ACTIVE_STATES_SQL} ORDER BY created_at`,
    [nodeId]
  );

  return rows.map(toLeasedJob);
};
