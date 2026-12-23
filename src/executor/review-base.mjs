import { openConflicts } from './conflict-hunks.mjs';
import { STALE_BASE } from './constants.mjs';
import { PermanentJobError } from './errors.mjs';
import { named } from './landing-rule.mjs';
import { identity, mergeTree, objectId } from './merge-work.mjs';
import { reviewPaths } from './worktree.mjs';

/** @import {GitOptions, Workspace, WorkspaceContext} from './types.d.ts' */
/** @import {Job} from '#services/types.d.ts' */

/** Where the work's own changes start. A branch can take in the target between
 * two reviews, and nobody has to review that part again.
 * @param {WorkspaceContext} context - Trusted Git runner
 * @param {GitOptions} options - Detached review
 * @param {string} start - Recorded start of the review
 * @param {string} merged - Newest target commit in the branch */
async function ownChanges(context, options, start, merged) {
  const taken = await context.probe(
    ['rev-list', '--count', `${start}..${merged}`],
    options
  );
  if (!Number(taken)) {
    return start;
  }
  const { tree } = await mergeTree(context, options, start, merged);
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
}

/** Check mergeability without changing the commit named by the verdict.
 * @param {WorkspaceContext} context - Trusted Git runner
 * @param {Workspace} workspace - Detached review
 * @param {Job} job - Pinned review
 * @param {string} target - Current target */
export async function prepareReview(context, workspace, job, target) {
  const options = { cwd: workspace.root, env: context.worktreeEnv(workspace) };
  /** @param {string[]} args - Git command */
  const run = args => context.run(args, options);
  const ancestor = await run(['merge-base', target, 'HEAD']);
  const merged = ancestor.trim();
  if (merged === job.metadata.reviewCommit) {
    // The work landed already and would have no changes of its own.
    return workspace;
  }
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
  const { reviewBase } = job.metadata;
  let start = merged;
  if (objectId.test(reviewBase)) {
    start = await ownChanges(context, options, reviewBase, merged);
    if (start !== reviewBase) {
      notes.push(
        `Use ${start} as the base of the diff, not ${reviewBase}. That leaves out what the branch took in from the target, which is not part of this work either. Conflict markers in the base show what the branch had to resolve.`
      );
    }
  } else {
    notes.push(`Review the pinned commit against merge base ${start}.`);
  }
  if (!notes.length) {
    return workspace;
  }
  const reviewFiles = await reviewPaths(start, 'HEAD', run);
  return { ...workspace, reviewFiles, baseUpdate: notes.join(' ') };
}
