import { conflict } from '#core/errors.mjs';

import { reviewGrants } from '../decisions.mjs';
import { lockSeriesJob } from './rows.mjs';

/** @import { ServiceDeps } from '../types.d.ts' */

/** @param {ServiceDeps} deps - Jobs and review grants
 * @param {string} kind - Kind of job
 * @param {string|null|undefined} work - Job or its parent before enqueue
 * @param {boolean|'try'} [lock] - Serialize the write with a review decision
 * @returns {ReturnType<typeof reviewGrants> | null} Grants of the series, or
 * null for anything but a review. */
const grantsForReview = (deps, kind, work, lock) =>
  kind === 'review' && work ? reviewGrants(deps, work, lock) : null;

/** @param {ServiceDeps} deps - Jobs and review grants
 * @param {string} kind - Kind of job
 * @param {string|null|undefined} work - Job to check
 * @param {boolean|'try'} [lock] - Serialize the write with a review decision
 * @returns {Promise<boolean>} Whether the owner stopped this series. */
export const reviewStopped = async (deps, kind, work, lock) => {
  const grants = await grantsForReview(deps, kind, work, lock);
  return grants?.cancelled ?? false;
};

/** @param {ServiceDeps} deps - Jobs and review grants
 * @param {string} kind - Kind of job
 * @param {string|null|undefined} work - Job or its parent before enqueue
 * @returns {Promise<string | null>} Locked series root, or null when the job is
 * no review. */
export const assertReviewActive = async (deps, kind, work) => {
  const grants = await grantsForReview(deps, kind, work, true);
  if (grants?.cancelled) {
    throw conflict(
      'The owner stopped this review series. Get a decision extending it before queuing another review.'
    );
  }
  return grants?.root ?? null;
};

/** For a new review. `startReview` locks the work, but the lock of the series
 * and that of the project come after those of jobs, so it is locked here.
 * @param {ServiceDeps} deps - Jobs and review grants
 * @param {string} source - Job to review, or the review to repeat
 * @param {string|null} [work] - Job to review
 * @returns {ReturnType<typeof assertReviewActive>} Locked series root */
export const lockActiveSeries = async (deps, source, work) => {
  await lockSeriesJob(deps, work ?? source);

  return assertReviewActive(deps, 'review', source);
};
