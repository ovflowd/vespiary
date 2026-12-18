import { conflict } from '#core/errors.mjs';

import { toJob } from './job-model.mjs';
import { forUpdate, fromJson, toJson } from './utils.mjs';

/** @import {ServiceDeps,Job} from './types.d.ts' */

/**
 * Reads the newest review even when it failed or is still running.
 * @param {ServiceDeps} deps - Store
 * @param {string} id - Parent
 * @returns {Promise<Job|null>} The review
 */
export const latestReview = async ({ store }, id) => {
  const row = await store.get(
    "SELECT * FROM jobs WHERE parent_id = ? AND kind = 'review' ORDER BY created_at DESC, id DESC LIMIT 1",
    [id]
  );
  return row ? toJob(row) : null;
};

/**
 * Scans only work completed during a standing grant.
 * @param {ServiceDeps} deps - Store
 * @param {string} project - Project id
 * @param {number} since - Start time
 * @returns {Promise<Job[]>} Oldest first
 */
export const landCandidates = async ({ store }, project, since) => {
  const rows = await store.all(
    "SELECT * FROM jobs WHERE project_id = ? AND state = 'succeeded' AND kind = 'agent' AND mode = 'rw' AND finished_at >= ? ORDER BY finished_at,id",
    [project, since]
  );
  return rows.map(toJob);
};

/**
 * Preserves concurrent acknowledgements while recording the outcome.
 * @param {ServiceDeps} deps - Store
 * @param {string} id - Job
 * @param {Record<string,unknown>} changes - Landing fields
 */
export const markLand = async ({ store, tx }, id, changes) =>
  tx.run(async () => {
    const row = await store.get(
      `SELECT metadata FROM jobs WHERE id = ?${forUpdate(store)}`,
      [id]
    );
    if (!row) {
      throw conflict('Job removed');
    }
    await store.run('UPDATE jobs SET metadata = ? WHERE id = ?', [
      toJson({ ...fromJson(row.metadata, {}), ...changes }),
      id,
    ]);
    await tx.append(
      'job.progress',
      { kind: 'job', id },
      { jobId: id, text: String(changes.landStatus), by: 'land' }
    );
  });
