import { fromJson } from '#store/columns.mjs';

import { toJob } from '../job-model.mjs';
import { activeSeries } from './state.mjs';
import { sha } from './verdict.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { Job, ServiceDeps } from '../types.d.ts' */

/** @param {Job} review - Candidate reviewer
 * @param {Job} work - Work to review
 * @returns {boolean} Whether this is a read-only review of exactly the work's
 * commit. */
export function matchesReview(review, work) {
  const head = work.metadata.commit;
  return (
    review.kind === 'review' &&
    review.mode === 'ro' &&
    review.parentId === work.id &&
    review.projectId === work.projectId &&
    sha.safeParse(head).success &&
    review.metadata.reviewCommit === head
  );
}

/** Resolve a manually queued review before the loop has adopted it.
 * @param {ServiceDeps} deps - Job store
 * @param {Row|undefined} child - Candidate job
 * @returns {Promise<Row | undefined>} Row of the series root, if the child
 * belongs to one. */
export async function childRoot({ store }, child) {
  if (!child) {
    return;
  }
  if (child.review_root) {
    return store.get('SELECT * FROM jobs WHERE id=?', [child.review_root]);
  }
  if (child.kind !== 'review' || !child.parent_id) {
    return;
  }
  const work = await store.get('SELECT * FROM jobs WHERE id=?', [
    child.parent_id,
  ]);
  if (!work || !matchesReview(toJob(child), toJob(work))) {
    return;
  }
  /** @type {Row|undefined} */
  let root = work;
  if (work.review_root) {
    root = await store.get('SELECT * FROM jobs WHERE id=?', [work.review_root]);
  }
  if (
    root &&
    activeSeries.includes(root.review_status) &&
    fromJson(root.review_data, {}).workId === work.id
  ) {
    return root;
  }
}
