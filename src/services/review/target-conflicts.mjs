import { qualifiedBranchName } from '#git/branches/work-target.mjs';
import { liveReviewTarget } from '#git/review-target.mjs';
import { fromJson } from '#store/columns.mjs';

import { toJob } from '../job-model.mjs';
import { latestPinnedReview } from './dispatch.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { Job, Project } from '../types.d.ts' */
/** @import { Context, Deps } from './autopilot.mjs' */

/** Bind a remote probe to the work and repository read again under lock.
 * @param {Project} project - Saved repository
 * @param {Job} work - Work to review
 * @returns {string|undefined} Snapshot key when a target conflict was reported */
function conflictKey(project, work) {
  const { commit, targetCommit, targetConflicts } = work.metadata;
  if (
    work.state === 'succeeded' &&
    typeof targetCommit === 'string' &&
    Array.isArray(targetConflicts) &&
    targetConflicts.length
  ) {
    return JSON.stringify([
      project.id,
      project.source,
      project.revision,
      work.id,
      work.baseRef,
      commit,
      targetCommit,
      targetConflicts,
    ]);
  }
}

/** @param {Deps} deps - Services outside the transaction
 * @param {Row} row - Series snapshot
 * @returns {Promise<{key:string,conflicted:boolean}|undefined>} Result bound to the probed input */
export async function probeConflict(deps, row) {
  const { workId } = fromJson(row.review_data, { workId: row.id });
  const workRow = await deps.store.get('SELECT * FROM jobs WHERE id=?', [
    workId,
  ]);
  if (!workRow) {
    return;
  }
  const work = toJob(workRow);
  if (!work.metadata.targetConflicts?.length || work.state !== 'succeeded') {
    return;
  }
  const project = await deps.projects.get(work.projectId, { idOnly: true });
  const key = conflictKey(project, work);
  if (key) {
    const pinned = await latestPinnedReview(deps, work);
    if (!pinned) {
      const branch =
        work.baseRef === null ? null : qualifiedBranchName(work.baseRef);
      const tip = await liveReviewTarget(deps, project, branch);
      return { key, conflicted: tip === work.metadata.targetCommit };
    }
  }
}

/** Check that the host observation belongs to the locked work and target.
 * @param {Context} ctx - Locked series
 * @param {Awaited<ReturnType<typeof probeConflict>>} probe - Host observation
 * @returns {Promise<boolean|undefined>} Whether the conflict is current, or
 * undefined when the series must wait for a fresh observation */
export async function recheckConflict({ deps, project, work }, probe) {
  const key = conflictKey(project, work);
  if (!key) {
    return false;
  }
  if (probe?.key === key) {
    return probe.conflicted;
  }
  const pinned = await latestPinnedReview(deps, work);
  if (pinned) {
    return false;
  }
}
