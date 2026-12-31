import { openConflicts } from './conflict-hunks.mjs';
import { STALE_BASE } from './constants.mjs';
import { PermanentJobError } from './errors.mjs';
import { named } from './landing-rule.mjs';
import { comparisonTree } from './merge-lists.mjs';
import { identity, loadMerge, objectId } from './merge-work.mjs';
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

/** Lines of commits a stacked review compares with besides its start. */
const TAKEN_IN_MAX = 5;

/** What stacked work has to show. Jobs push to the branch below it without a
 * review, so what that branch shares with the work is no reason to leave
 * anything out: all since the start of the work counts. The work can also take
 * in a change of that branch and drop it again, which only shows against the
 * commit it came from.
 * @param {WorkspaceContext} context - Trusted Git runner
 * @param {GitOptions} options - Detached review
 * @param {string} start - Where the work started
 * @param {string} target - Tip of the branch below
 * @returns {Promise<{files:string[]|undefined,notes:string[]}>} Changed files,
 * those since the start first, and what to compare with */
const stackedChanges = async (context, options, start, target) => {
  /** @type {(args:string[])=>Promise<string>} */
  const run = args => context.run(args, options);
  const shared = await run(['merge-base', '--all', target, 'HEAD']);
  const own = await reviewPaths(start, 'HEAD', run);
  const files = new Set(own);
  const bases = [];
  for (const base of shared.split('\n').filter(Boolean)) {
    const ancestry = ['merge-base', '--is-ancestor', base, start];
    const below = await context.probe(ancestry, options);
    if (below !== null) {
      continue;
    }
    const changed = await reviewPaths(base, 'HEAD', run);
    if (changed) {
      bases.push(base);
      changed.forEach(file => files.add(file));
    }
  }
  if (bases.length > TAKEN_IN_MAX) {
    throw new PermanentJobError(
      `the work and the branch below it share ${bases.length} separate lines of commits, too many to review together. Rebase the work and request a review of the new commit.`
    );
  }
  const notes = bases.map(
    base =>
      `Also read the diff from ${base} to HEAD: the work took that commit in and can undo changes of it, which the first diff does not show.`
  );
  if (bases.length) {
    notes.unshift(`Use ${start} as the base of the diff.`);
    notes.push(
      'Count the files of all these diffs as changed, and report the inspected ones as paths, not as indices.'
    );
  }
  return { files: files.size ? [...files] : undefined, notes };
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
  const { reviewBase, reviewStacked } = job.metadata;
  if (reviewStacked && objectId.test(reviewBase)) {
    await loadMerge(context, workspace, [reviewBase, merged], auth);
    const own = await stackedChanges(context, options, reviewBase, target);
    notes.push(...own.notes);
    return {
      ...workspace,
      reviewFiles: own.files,
      baseUpdate: notes.join(' '),
    };
  }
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
