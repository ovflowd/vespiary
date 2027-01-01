import { policyFor as queuePolicy } from '#git/queue/policy.mjs';
import { fromJson } from '#store/columns.mjs';

import { toJob } from '../job-model.mjs';
import { getValue } from '../kv.mjs';
import { activeSeries } from './state.mjs';
import { sha } from './verdict.mjs';

/** @import { Context } from './autopilot.mjs' */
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
 * @param {ServiceDeps & {shared?: {jobRow: (id: string) => Promise<Row|undefined>}}} deps - Job
 * store, and the jobs that were read together
 * @param {Row|undefined} child - Candidate job
 * @returns {Promise<Row | undefined>} Row of the series root, if the child
 * belongs to one. */
export async function childRoot({ store, shared }, child) {
  if (!child) {
    return;
  }
  const jobRow =
    shared?.jobRow ?? (id => store.get('SELECT * FROM jobs WHERE id=?', [id]));
  if (child.review_root) {
    return jobRow(child.review_root);
  }
  if (child.kind !== 'review' || !child.parent_id) {
    return;
  }
  const work = await jobRow(child.parent_id);
  if (!work || !matchesReview(toJob(child), toJob(work))) {
    return;
  }
  /** @type {Row|undefined} */
  let root = work;
  if (work.review_root) {
    root = await jobRow(work.review_root);
  }
  if (
    root &&
    activeSeries.includes(root.review_status) &&
    fromJson(root.review_data, {}).workId === work.id
  ) {
    return root;
  }
}

/** A previous leader may have requested only the last fix. Adjusting the
 * checkout diff for upstream changes leaves this original pin intact.
 * @param {{root:Job, work:Job}} ctx - Review series
 * @param {Job} review - Finished attempt
 * @returns {boolean} Whether the complete fix still needs review */
export function partialFixReview({ root, work }, review) {
  return (
    review.state === 'succeeded' &&
    work.createdBy === 'review-autopilot' &&
    work.id !== root.id &&
    Boolean(root.metadata.baseCommit) &&
    review.metadata.reviewBase !== root.metadata.baseCommit
  );
}

/** Review-only projects can still inspect an old fix without its original base.
 * @param {Context} ctx - Work awaiting approval
 * @returns {Promise<string|undefined>} Why a queue cannot take the fix */
export async function missingFixBase({ root, work, project, deps }) {
  if (
    work.id === root.id ||
    work.createdBy !== 'review-autopilot' ||
    sha.safeParse(root.metadata.baseCommit).success ||
    project.sourceKind !== 'git' ||
    !project.pushBranches
  ) {
    return;
  }
  const services = {
    settings: deps.settings,
    kv: { get: getValue.bind(null, deps) },
  };
  const policy = await queuePolicy({ services }, project);
  if (policy.enabled) {
    return 'Missing original base. Submit the complete change on the current target for a new review.';
  }
}

/** @param {{workId?:string,history:Record<string,any>[]}} data - Attempts of this work
 * @returns {Set<string|undefined>} Providers that declined this checkout */
export function declinedProviders(data) {
  return new Set(
    data.history
      .filter(item => item.workId === data.workId)
      .flatMap(item =>
        // Earlier versions recorded any report they refused, without a decline.
        item.refused && item.declined
          ? [item.provider]
          : (item.declinedTriage ?? [])
      )
  );
}
