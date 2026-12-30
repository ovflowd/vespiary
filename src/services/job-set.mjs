import { hash } from 'node:crypto';

import { z } from 'zod';

import { conflict } from '#core/errors.mjs';
import { sqlList } from '#store/sql.mjs';

import {
  DELETE_CHUNK,
  DELETED_JOBS_NAMESPACE,
  HISTORY_STATES,
  ISSUE_REQUESTS_NAMESPACE,
  JOB_SOURCE_BASES_NAMESPACE,
  MAX_DELETE_IDS,
  MAX_JOB_SEARCH,
} from './constants.mjs';
import { getValue } from './kv.mjs';
import { preserveHistory } from './merge-history.mjs';

/** @import {ServiceDeps} from './types.d.ts' */

export const bulkFields = {
  preview: z.literal(true).optional(),
  expected: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
};

export const removeSchema = z.union([
  z.strictObject({
    ...bulkFields,
    ids: z.array(z.string().min(1).max(100)).min(1).max(MAX_DELETE_IDS),
  }),
  // A filter delete needs `all: true`, so a client that sends an empty body
  // by mistake cannot wipe the whole history.
  z.strictObject({
    ...bulkFields,
    all: z.literal(true),
    q: z.string().trim().min(1).max(MAX_JOB_SEARCH).optional(),
    project: z.string().min(1).optional(),
    state: z
      .union([z.enum(HISTORY_STATES), z.array(z.enum(HISTORY_STATES)).min(1)])
      .optional(),
  }),
]);

/**
 * Fingerprints the complete set independently of database row order.
 *
 * @param {string[]} ids - Matching job ids
 * @returns {string} The digest for a bulk confirmation
 */
export const jobDigest = ids => hash('sha256', JSON.stringify(ids.toSorted()));

/**
 * Checks the locked rows before any writes.
 *
 * @param {string[]} ids - Current job ids
 * @param {string} [expected] - The confirmed digest
 * @returns {void}
 */
export const checkJobs = (ids, expected) => {
  if (expected !== undefined && jobDigest(ids) !== expected) {
    throw conflict('matching jobs changed, confirm again');
  }
};

/**
 * Deletes the rows of finished jobs: their stored results and samples, then
 * the jobs, a chunk of ids at a time. Usage rows stay, so token and cost
 * totals do not change, and events and audit entries age out as usual. Each
 * deletion is recorded for good: the janitor of a node, which may be off for
 * long, removes a job's folder only for one recorded here.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string[]} ids - The jobs, all locked and finished
 * @returns {Promise<void>}
 */
export const deleteJobRows = async (deps, ids) => {
  const { store } = deps;
  for (let start = 0; start < ids.length; start += DELETE_CHUNK) {
    const chunk = ids.slice(start, start + DELETE_CHUNK);
    const inChunk = sqlList(chunk);

    await preserveHistory(deps, chunk);
    await store.run(
      `DELETE FROM job_results WHERE job_id IN ${inChunk}`,
      chunk
    );
    await store.run(
      `DELETE FROM samples WHERE subject_kind = 'job' AND subject_id IN ${inChunk}`,
      chunk
    );
    await store.run(
      `DELETE FROM kv WHERE namespace IN (?, ?) AND key IN ${inChunk}`,
      [ISSUE_REQUESTS_NAMESPACE, JOB_SOURCE_BASES_NAMESPACE, ...chunk]
    );
    await store.run(
      `INSERT INTO kv (namespace, key, value, updated_at)
       SELECT ?, id, 'true', ? FROM jobs
        WHERE id IN ${inChunk} AND state IN ${sqlList(HISTORY_STATES)}
       ON CONFLICT (namespace, key) DO NOTHING`,
      [DELETED_JOBS_NAMESPACE, deps.clock.now(), ...chunk, ...HISTORY_STATES]
    );
    await store.run(
      `DELETE FROM jobs WHERE id IN ${inChunk} AND state IN ${sqlList(HISTORY_STATES)}`,
      [...chunk, ...HISTORY_STATES]
    );
  }
};

/**
 * Whether a job was deleted from the history. One this store never had, as
 * after a change of database or the restore of an older backup, was not.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} id - The job id
 * @returns {Promise<boolean>} True when its deletion is recorded
 */
export const wasDeleted = async (deps, id) => {
  const recorded = await getValue(deps, DELETED_JOBS_NAMESPACE, id);

  return recorded === true;
};

/**
 * Whether this store has or had any of these jobs. Usage outlives its job, so
 * it also tells of jobs deleted before deletions were recorded.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string[]} ids - Job ids
 * @returns {Promise<boolean>} False when it knows none of them
 */
export const knowsAny = async ({ store }, ids) => {
  for (let start = 0; start < ids.length; start += DELETE_CHUNK) {
    const chunk = ids.slice(start, start + DELETE_CHUNK);
    const inChunk = sqlList(chunk);
    const row = await store.get(
      `SELECT id FROM jobs WHERE id IN ${inChunk}
       UNION ALL SELECT key FROM kv WHERE namespace = ? AND key IN ${inChunk}
       UNION ALL SELECT job_id FROM usage WHERE job_id IN ${inChunk}
       LIMIT 1`,
      [...chunk, DELETED_JOBS_NAMESPACE, ...chunk, ...chunk]
    );
    if (row) {
      return true;
    }
  }

  return false;
};
