import { conflict } from '#core/errors.mjs';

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
 * @param {import('./types.d.ts').PushCheckpoint} [checkpoint] - Evidence on a security failure
 * @returns {Promise<Job>} Updated job
 */
export const recordPush = async (deps, job, error, checkpoint) => {
  return deps.tx.run(async () => {
    const row = await lockJob(deps, job.id);
    const current = toJob(row);
    if (
      current.state !== job.state ||
      current.attempts !== job.attempts ||
      current.metadata.commit !== job.metadata.commit ||
      current.metadata.pushed
    ) {
      throw conflict('job changed while pushing');
    }
    const metadata = {
      ...current.metadata,
      pushed: error === null,
      gitError: error,
      pushCheckpoint:
        error === null
          ? undefined
          : (checkpoint ?? current.metadata.pushCheckpoint),
      pushSkipped: null,
    };
    await deps.store.run(
      'UPDATE jobs SET metadata = ?, updated_at = ? WHERE id = ?',
      [toJson(metadata), deps.clock.now(), job.id]
    );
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
