import { qualifiedBranchName } from '#git/branches/work-target.mjs';

import { resolveBase } from './branches.mjs';
import { openConflicts } from './conflict-hunks.mjs';
import { STALE_BASE } from './constants.mjs';
import { PermanentJobError } from './errors.mjs';
import { named } from './landing-rule.mjs';
import { comparisonTree } from './merge-lists.mjs';
import { identity, loadMerge, objectId } from './merge-work.mjs';
import { TRACKING } from './tracking-refs.mjs';
import { worktreeOptions } from './workspace-context.mjs';
import { reviewPaths } from './worktree.mjs';

/** @import {GitOptions, Workspace, WorkspaceContext} from './types.d.ts' */
/** @import {Job} from '#services/types.d.ts' */

/** Where the work's own changes start. A branch can take in the target between
 * two reviews, and nobody has to review that part again.
 * @param {WorkspaceContext} context - Trusted Git runner
 * @param {GitOptions} options - Detached review
 * @param {string} start - Recorded start of the review
 * @param {string} merged - Newest target commit in the branch
 * @returns {Promise<string>}
 * The commit to use as the comparison boundary for the reviewed work.
 */
const ownChanges = async (context, options, start, merged) => {
  const taken = await context.probe(
    ['rev-list', '--count', `${start}..${merged}`],
    options
  );
  if (taken === null) {
    // The clone never had this start, so nobody can tell what is new since.
    return merged;
  }
  if (!Number(taken)) {
    return start;
  }
  const tree = await comparisonTree(context, options, start, merged);
  const trees = await context.run(
    ['rev-parse', 'HEAD^{tree}', `${merged}^{tree}`],
    options
  );
  if (trees.split('\n').includes(tree)) {
    // Either only the target came in, for example when a fix disputes every
    // finding, or no review has seen any of the work yet. Then all of it is up
    // for review.
    return merged;
  }
  const commit = await context.run(
    [
      ...identity,
      'commit-tree',
      tree,
      '-p',
      start,
      '-p',
      merged,
      '-m',
      'Reviewed work on a newer target',
    ],
    options
  );
  return commit.trim();
};

/** Legacy reviews with no recoverable source have no known target.
 * @param {Job} job - Pinned review or writable work
 * @param {string} [branch] - Host branch selected by checkout
 * @returns {string | null | undefined}
 * Undefined for an unknown target, or null for the repository default.
 */
export const targetRef = (job, branch) => {
  if (job.kind !== 'review') {
    return branch ? `${TRACKING}${branch}` : job.baseRef;
  }
  const target = job.metadata?.reviewBaseRef;
  return typeof target === 'string' || target === null ? target : undefined;
};

/** The target of a review whose start nobody vouched for. It is looked up by
 * name alone, so that the reported start cannot stand in for it.
 * @param {WorkspaceContext} context - Trusted Git runner
 * @param {Workspace} workspace - Detached review of a clone
 * @param {string|null} baseRef - Target as the primary recorded it
 * @returns {Promise<string>} Its tip, else where the work left the default branch
 */
export const namedTarget = async (context, workspace, baseRef) => {
  const repoDir = String(workspace.repoDir);
  const name = baseRef && qualifiedBranchName(baseRef);
  try {
    const found = await resolveBase(context, repoDir, {
      baseRef: name,
      remote: true,
    });
    return found.baseCommit;
  } catch (error) {
    if (!(error instanceof PermanentJobError)) {
      throw error;
    }
  }
  // The named branch is gone, so all since the work left the default branch is
  // up for review.
  const { baseCommit } = await resolveBase(context, repoDir, {
    baseRef: null,
    remote: true,
  });
  const shared = await context.probe(
    ['merge-base', baseCommit, 'HEAD'],
    worktreeOptions(context, workspace)
  );
  return shared?.trim() || baseCommit;
};

/** Check mergeability without changing the commit named by the verdict.
 * @param {WorkspaceContext} context - Trusted Git runner
 * @param {Workspace} workspace - Detached review
 * @param {Job} job - Pinned review
 * @param {{target:string,auth?:Record<string,string>}} remote - Current target and transport environment
 * @returns {Promise<Workspace>}
 * The same pinned checkout, with mergeability evidence when available.
 */
export async function prepareReview(context, workspace, job, { target, auth }) {
  const options = worktreeOptions(context, workspace);
  /**
   * @param {string[]} args - Git command
   * @returns {Promise<string>} Git output from the scratch review export.
   */
  const run = args => context.run(args, options);
  const ancestor = await run(['merge-base', target, 'HEAD']);
  const merged = ancestor.trim();
  if (merged === job.metadata.reviewCommit) {
    // The work landed already and would have no changes of its own.
    return workspace;
  }
  await loadMerge(context, workspace, [target, 'HEAD'], auth);
  const notes = [];
  if (merged !== target) {
    const conflicts = await openConflicts(run, target, 'HEAD');
    if (conflicts.length) {
      throw new PermanentJobError(
        `${STALE_BASE} (${target}). Resolve merge conflicts with the target in ${named(conflicts)} on the author's branch and request a review of the new commit.`
      );
    }
    notes.push(
      `The work was checked on ${merged}. The target has moved to ${target} since. What changed there is not part of this work.`
    );
  }
  const { reviewBase, checkReviewBase } = job.metadata;
  let start = merged;
  if (objectId.test(reviewBase)) {
    // After a force push, the host may have dropped this commit. Nobody can
    // tell then what was new since, and all of the work is up for review.
    let loaded = false;
    try {
      await loadMerge(context, workspace, [reviewBase, merged], auth);
      loaded = true;
    } catch {
      // Keep the merge base only when the previous review cannot be loaded.
    }

    // Nobody has vouched for a start the target lacks, so all from the merge
    // base is up for review.
    if (loaded && checkReviewBase) {
      const known = await context.probe(
        ['merge-base', '--is-ancestor', reviewBase, target],
        options
      );
      loaded = known !== null;
    }
    if (loaded) {
      start = await ownChanges(context, options, reviewBase, merged);
    }
  }
  if (start !== reviewBase) {
    notes.push(
      `Use ${start} as the base of the diff. This base takes precedence over the queued task's comparison base for the review, inspected paths and zero-based file indices. It excludes changes inherited from the target. Conflict markers in the base show what the branch had to resolve.`
    );
  }
  if (!notes.length) {
    return workspace;
  }
  const reviewFiles = await reviewPaths(start, 'HEAD', run);
  return { ...workspace, reviewFiles, baseUpdate: notes.join(' ') };
}
