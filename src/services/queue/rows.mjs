import { conflict, notFound } from '#core/errors.mjs';

import { ACTIVE_STATES, ACTIVE_STATES_SQL, RANK_STEP } from '../constants.mjs';
import { retryCheckpoint } from '../job-branch.mjs';
import { toJob, toLeasedJob } from '../job-model.mjs';
import { forUpdate, fromJson } from '../utils.mjs';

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
 * Reads a job's row, locking it on Postgres.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} id - The job id
 * @returns {Promise<Row>} The row
 */
export const lockJob = async ({ store }, id) => {
  const row = await store.get(
    `SELECT * FROM jobs WHERE id = ?${forUpdate(store)}`,
    [id]
  );

  if (!row) {
    throw notFound(`job ${id} not found`);
  }

  return row;
};

/**
 * Reads a job after a change.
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
 * repeated moves left no room between two of them.
 *
 * @param {ServiceDeps} deps - The store
 * @param {number} priority - The priority
 * @returns {Promise<void>}
 */
export const renumber = async ({ store }, priority) => {
  const rows = await store.all(
    "SELECT id FROM jobs WHERE state = 'queued' AND priority = ? ORDER BY rank ASC, created_at ASC",
    [priority]
  );

  for (const [index, row] of rows.entries()) {
    await store.run('UPDATE jobs SET rank = ? WHERE id = ?', [
      (index + 1) * RANK_STEP,
      row.id,
    ]);
  }
};

/**
 * The queued jobs in scheduling order.
 *
 * @param {ServiceDeps} deps - The store
 * @returns {Promise<Row[]>} Their ids, projects, priorities and ranks
 */
export const queuedOrder = ({ store }) =>
  store.all(
    "SELECT id, project_id, priority, rank FROM jobs WHERE state = 'queued' ORDER BY priority DESC, rank ASC, created_at ASC,id ASC"
  );

/**
 * A job's metadata without its park reason, for a job leaving `parked`.
 *
 * @param {Row} row - The job's row
 * @returns {Record<string, unknown>} The metadata
 */
export const unparkedMetadata = row => {
  const { parkReason: _parkReason, ...metadata } = fromJson(row.metadata, {});

  return metadata;
};

/**
 * Reject a stale candidate if another node claimed it or its provider changed.
 * @param {QueueDeps} deps - Services
 * @param {Row} row - Candidate
 * @param {{nodeId:string,token:string,now:number}} lease - Lease details
 * @returns {Promise<boolean>} True when claimed
 */
export const claim = async (
  { store, leaseTtlMs },
  row,
  { nodeId, token, now }
) => {
  const result = await store.run(
    `UPDATE jobs SET state = 'leased', model = ?, effort = ?, lease_node = ?, lease_token = ?, lease_expires_at = ?, updated_at = ?
     WHERE id = ? AND state = 'queued' AND provider = ? AND updated_at = ?`,
    [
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

/**
 * Do remote I/O before taking the queue lock. Only the same failed attempt
 * may use the result when the transaction starts.
 * @param {QueueDeps} deps - Queue and daemon verifier
 * @param {string} id - Job being retried
 * @returns {Promise<(row:Row)=>void>} Check against the locked row
 */
export const verifyRetry = async (deps, id) => {
  const prior = await deps.store.get('SELECT * FROM jobs WHERE id = ?', [id]);
  if (prior?.state === 'failed') {
    const job = toJob(prior);
    const checkpoint = retryCheckpoint(job.metadata.pushCheckpoint, job.error);
    if (checkpoint) {
      if (!deps.verifyPush) {
        throw conflict(
          'retry requires daemon verification of the original remote snapshot'
        );
      }
      await deps.verifyPush(job, checkpoint);
    }
  }

  return row => {
    if (
      !prior ||
      row.state !== prior.state ||
      row.updated_at !== prior.updated_at ||
      row.error !== prior.error ||
      JSON.stringify(row.metadata) !== JSON.stringify(prior.metadata)
    ) {
      throw conflict('job changed while checking retry');
    }
  };
};
