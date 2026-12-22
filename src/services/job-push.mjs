import { conflict } from '#core/errors.mjs';

import { published } from './ci.mjs';
import { toJob } from './job-model.mjs';
import { lockJob, reload } from './queue/rows.mjs';
import { toJson } from './utils.mjs';

/** @import { Job, JobsDeps } from './types.d.ts' */

/**
 * Records a manual push without losing unrelated annotations or updating a
 * different attempt.
 *
 * @param {JobsDeps} deps - Store and clock
 * @param {Job} job - The attempt pushed
 * @param {string | null} error - Remote rejection, or null on success
 * @param {string|null} [branch] - Published branch after recovery
 * @returns {Promise<Job>} Updated job
 */
export const recordPush = async (deps, job, error, branch = job.branch) => {
  return deps.tx.run(async () => {
    const row = await lockJob(deps, job.id);
    const current = toJob(row);
    if (
      current.state !== job.state ||
      current.attempts !== job.attempts ||
      current.branch !== job.branch ||
      current.metadata.commit !== job.metadata.commit ||
      current.metadata.pushed
    ) {
      throw conflict('job changed while pushing');
    }
    const metadata = {
      ...current.metadata,
      pushed: error === null,
      gitError: error,
      pushSkipped: null,
      ...(error === null && branch && { mergeBranch: branch }),
    };
    await deps.store.run(
      'UPDATE jobs SET metadata = ?, branch = ?, updated_at = ? WHERE id = ?',
      [toJson(metadata), branch, deps.clock.now(), job.id]
    );
    await published(deps, job.projectId, metadata);
    return reload(deps, job.id);
  });
};

/**
 * Update the host snapshot without overwriting a subsequent delivery.
 * @param {JobsDeps} deps - Services
 * @param {string} id - Job
 * @param {number} number - PR
 * @param {'merged'|'closed'} state - Host state
 */
export const recordPullState = async (deps, id, number, state) =>
  deps.tx.run(async () => {
    const row = await lockJob(deps, id);
    const { metadata } = toJob(row);
    if (
      metadata.pullRequest?.number !== number ||
      metadata.pullRequest.state === state
    ) {
      return false;
    }
    await deps.store.run(
      'UPDATE jobs SET metadata = ?, updated_at = ? WHERE id = ?',
      [
        toJson({ ...metadata, pullRequest: { number, state } }),
        deps.clock.now(),
        id,
      ]
    );
    return true;
  });
