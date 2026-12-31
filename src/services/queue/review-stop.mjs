import { conflict, invalid } from '#core/errors.mjs';
import { fromJson } from '#store/columns.mjs';

import { reviewGrants } from '../decisions.mjs';
import { activeSeries } from '../review/state.mjs';
import { lockJob } from './rows.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { QueueDeps, ServiceDeps } from '../types.d.ts' */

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

/** @param {Row} root - Review series root
 * @returns {boolean} Whether automatic review still reserves its branch */
export const fixReserved = root =>
  fromJson(root.review_data, {}).policy === 'converge' &&
  activeSeries.includes(root.review_status);

/** Serialize fixes with the controller before either caller can enqueue.
 * @param {QueueDeps} deps - Queue
 * @param {string} id - Continued work
 * @param {boolean} managed - Daemon dispatch
 * @param {string} [project] - Required project for a rebuild */
export async function assertFixSlot(deps, id, managed, project) {
  const parent = await deps.store.get(
    'SELECT review_root,project_id FROM jobs WHERE id=?',
    [id]
  );
  if (project && parent?.project_id !== project) {
    throw invalid(
      'A rebuild requires its original reviewed job in this project'
    );
  }
  const root = await lockJob(deps, parent?.review_root ?? id);
  const data = fromJson(root.review_data, {});
  if (!fixReserved(root)) {
    return;
  }
  if (!managed || data.workId !== id) {
    throw conflict('Review autopilot already manages this work item');
  }
  const active = await deps.store.get(
    "SELECT id FROM jobs WHERE review_root=? AND mode='rw' AND state IN ('queued','leased','running','parked')",
    [root.id]
  );
  if (active) {
    throw conflict(`Fix ${active.id} is already active`);
  }
}
