import { conflict } from '#core/errors.mjs';

import { reviewGrants } from '../decisions.mjs';

/** @param {import('../types.d.ts').ServiceDeps} deps - Jobs and review grants
 * @param {string} kind - Kind of job
 * @param {string|null|undefined} work - Job or its parent before enqueue
 * @param {boolean|'try'} [lock] - Serialize the write with a review decision */
const grantsForReview = (deps, kind, work, lock) =>
  kind === 'review' && work ? reviewGrants(deps, work, lock) : null;

/** @param {import('../types.d.ts').ServiceDeps} deps - Jobs and review grants
 * @param {string} kind - Kind of job
 * @param {string|null|undefined} work - Job to check
 * @param {boolean|'try'} [lock] - Serialize the write with a review decision */
export const reviewStopped = async (deps, kind, work, lock) => {
  const grants = await grantsForReview(deps, kind, work, lock);
  return grants?.cancelled ?? false;
};

/** @param {import('../types.d.ts').ServiceDeps} deps - Jobs and review grants
 * @param {string} kind - Kind of job
 * @param {string|null|undefined} work - Job or its parent before enqueue */
export const assertReviewActive = async (deps, kind, work) => {
  const grants = await grantsForReview(deps, kind, work, true);
  if (grants?.cancelled) {
    throw conflict(
      'The owner stopped this review series. Get a decision extending it before queuing another review.'
    );
  }
  return grants?.root ?? null;
};
