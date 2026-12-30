import { toJob } from '../job-model.mjs';
import { latestReview } from '../merge-policy.mjs';
import { freshAfterLoop } from './state.mjs';

/** @import {Deps} from './autopilot.mjs' */
/** @import {loopQueue} from './followup-work.mjs' */
/** @import {Loop} from './loop-upkeep.mjs' */

/** Check only the current work of a stuck loop. A prior round's approval
 * says nothing about a fix made since then.
 * @param {Deps} deps - Services
 * @param {Loop} loop - Stuck series
 * @param {Awaited<ReturnType<typeof loopQueue>>['heads']} heads - Active entries
 * @returns {Promise<'queued'|'reviewed'|undefined>} What replaced the loop */
export async function recovery(deps, { root, data, rounds }, heads) {
  const id = data.workId ?? root.id;
  const row = rounds.find(
    item => item.id === id && item.project_id === root.project_id
  );
  if (!row) {
    return;
  }
  const work = toJob(row);
  const head = work.metadata.commit;
  if (!head) {
    return;
  }
  const entry = heads.get(id);
  if (
    entry &&
    entry.project === work.projectId &&
    entry.head === head &&
    entry.reviewedAt >= Number(root.review_cutoff_at ?? root.updated_at)
  ) {
    return 'queued';
  }
  const review = await latestReview(deps, id);
  if (
    review?.state === 'succeeded' &&
    review.metadata.verdict === 'APPROVED' &&
    review.metadata.reviewedSha === head
  ) {
    const fresh = await freshAfterLoop(deps, toJob(root), work, review);
    if (fresh) {
      return 'reviewed';
    }
  }
}
