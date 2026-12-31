import { requestedBranch } from '#git/branches/work-target.mjs';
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

/** @param {Job} work - Work to review
 * @returns {boolean} Whether it has conflicts that name no target commit, which
 * nothing can clear */
function unbound({ state, metadata: { targetCommit, targetConflicts } }) {
  return (
    state === 'succeeded' &&
    typeof targetCommit !== 'string' &&
    Array.isArray(targetConflicts) &&
    targetConflicts.length > 0
  );
}

/** Publication checks the immediate checkout, which may be a stack branch.
 * @param {Job['baseRef']} baseRef - Original checkout request
 * @param {string|null} checkedOutBase - Exact host branch selected by checkout
 * @returns {string|null|undefined} Branch, remote HEAD, or unknown */
function conflictTarget(baseRef, checkedOutBase) {
  if (baseRef === null) {
    return checkedOutBase || null;
  }
  if (checkedOutBase !== null) {
    return checkedOutBase || undefined;
  }
  return requestedBranch(baseRef);
}

/** @param {Deps} deps - Services outside the transaction
 * @param {Row} row - Series snapshot
 * @returns {Promise<{key:string,branch?:string|null,conflicted:boolean}|undefined>} Result bound to the probed input */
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
      const branch = conflictTarget(work.baseRef, workRow.checked_out_base);
      if (branch === undefined) {
        return { key, conflicted: false };
      }
      const tip = await liveReviewTarget(deps, project, branch);
      return { key, branch, conflicted: tip === work.metadata.targetCommit };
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
    return unbound(work);
  }
  if (probe?.key === key) {
    const row = await deps.store.get(
      'SELECT checked_out_base FROM jobs WHERE project_id=? AND id=?',
      [project.id, work.id]
    );
    if (
      row &&
      conflictTarget(work.baseRef, row.checked_out_base) === probe.branch
    ) {
      return probe.conflicted;
    }
  }
  const pinned = await latestPinnedReview(deps, work);
  if (pinned) {
    return false;
  }
}
