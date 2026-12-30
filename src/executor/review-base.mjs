import { qualifiedBranchName } from '#git/branches/work-target.mjs';

import { resolveBase, resolveCommit } from './branches.mjs';
import { openConflicts } from './conflict-hunks.mjs';
import { STALE_BASE, TAGS, TRACKED_HEAD, TRACKING } from './constants.mjs';
import { PermanentJobError } from './errors.mjs';
import { isIntegration } from './integration-job.mjs';
import { named } from './landing-rule.mjs';
import { comparisonTree } from './merge-lists.mjs';
import { identity, loadMerge, objectId } from './merge-work.mjs';
import { hostTag } from './origin-fetch.mjs';
import { reviewPaths } from './review-view.mjs';
import { worktreeOptions } from './workspace-context.mjs';

/** @import {GitOptions, Workspace, WorkspaceContext} from './types.d.ts' */
/** @import {Job} from '#services/types.d.ts' */
/** @import {ReviewRepository} from './review-history.mjs' */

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

/**
 * @param {string | null} baseRef - Target of a review, as the work named it
 * @returns {string[]} The refs of the host it can stand for, first choice first
 */
const hostRefs = baseRef => {
  if (!baseRef) {
    return [TRACKED_HEAD];
  }
  if (baseRef.startsWith(TAGS)) {
    return [baseRef];
  }
  const name = qualifiedBranchName(baseRef);
  if (name !== baseRef) {
    return [`${TRACKING}${name}`];
  }
  const refs = [`${TRACKING}${name}`, `${TAGS}${name}`];

  // A branch of that very name, else the one that `origin/` shortens.
  return name.startsWith('origin/')
    ? [...refs, `${TRACKING}${name.slice('origin/'.length)}`]
    : refs;
};

/** The target of a hosted project's review. Jobs can write every branch and tag
 * in the clone, also one for a target the host no longer has, so no name is
 * looked up there, and nothing stands in for a target that is gone.
 * @param {WorkspaceContext} context - Trusted Git runner
 * @param {Workspace} workspace - Detached review of a clone
 * @param {string|null} baseRef - Target as the primary recorded it
 * @param {Record<string,string>} [auth] - The job's git credential
 * @returns {Promise<string>} Its commit
 * @throws {PermanentJobError} When the host has no such branch or tag
 */
const hostTarget = async (context, workspace, baseRef, auth = {}) => {
  const repoDir = String(workspace.repoDir);
  // A full id of this repository's format means one commit, whoever says it.
  const length = String(workspace.baseCommit).length;
  // Git reads an id in capitals too, and the work started there.
  const id = baseRef?.toLowerCase();
  if (id?.length === length && objectId.test(id)) {
    return id;
  }
  for (const ref of hostRefs(baseRef)) {
    // The last fetch named the branches. Tags are asked for one by one.
    let commit = context.tips.get(repoDir)?.get(ref);
    if (ref.startsWith(TAGS)) {
      commit = await hostTag(context, repoDir, auth, ref);
    }
    if (commit) {
      return commit;
    }
  }
  const gone = baseRef
    ? `the host has no branch or tag ${baseRef}. Push it to the host again, then retry this review. Or queue the work again with a target the host has; a commit counts only by its full id`
    : 'the host names no default branch. Set one on the Git host, then retry this review';
  throw new PermanentJobError(`the target branch is gone: ${gone}`);
};

/** Check mergeability without changing the commit named by the verdict.
 * @param {WorkspaceContext} context - Trusted Git runner
 * @param {Workspace} workspace - Detached review
 * @param {Job} job - Pinned review
 * @param {{target:string,auth?:Record<string,string>}} remote - Current target and transport environment
 * @returns {Promise<Workspace>}
 * The same pinned checkout, with mergeability evidence when available.
 */
export async function prepareReview(context, workspace, job, remote) {
  const { auth } = remote;
  const options = worktreeOptions(context, workspace);
  /**
   * @param {string[]} args - Git command
   * @returns {Promise<string>} Git output from the scratch review export.
   */
  const run = args => context.run(args, options);
  // A full id can be that of an annotated tag.
  const peeled = await run(['rev-parse', `${remote.target}^{commit}`]);
  const target = peeled.trim();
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
      // The target says how its files merge: the work could say `-merge` and
      // keep its own side, and so take a file out of what is up for review.
      const env = { ...options.env, GIT_ATTR_SOURCE: target };
      const at = { ...options, env };
      start = await ownChanges(context, at, reviewBase, merged);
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

/** Return the current target of work that has to follow it.
 * @param {WorkspaceContext} context - Trusted Git runner
 * @param {Workspace} workspace - Prepared worktree
 * @param {Job} job - Job whose base is tracked
 * @param {Record<string,string>} [auth] - The job's git credential, to ask the
 * host for a review's tag
 * @returns {Promise<string | null>} Null when no target can be resolved.
 * @throws {PermanentJobError} When the target is gone
 */
export const currentTarget = async (context, workspace, job, auth) => {
  if (
    !workspace.repoDir ||
    !workspace.isGit ||
    isIntegration(job) ||
    !(job.mode === 'rw' || typeof job.metadata?.reviewCommit === 'string')
  ) {
    return null;
  }
  const baseRef = targetRef(job, workspace.checkedOutBase);
  if (baseRef === undefined) {
    return null;
  }
  if (job.kind === 'review' && workspace.remote) {
    return hostTarget(context, workspace, baseRef, auth);
  }
  const recorded =
    job.kind === 'review' ? job.metadata?.reviewBase : workspace.baseCommit;
  const start = [recorded, baseRef].find(value => objectId.test(value));
  const { baseCommit } = await resolveBase(context, workspace.repoDir, {
    baseRef,
    remote: workspace.remote,
    start: start ?? null,
  });
  return baseCommit;
};

/**
 * Brings a review up to date with its target, which it never merges.
 *
 * @param {WorkspaceContext} context - Trusted Git runner
 * @param {Workspace} workspace - Prepared checkout
 * @param {Job} job - The review
 * @param {{auth?:Record<string,string>,history?:ReviewRepository}} remote - Git
 * credential, and the repository the review reads
 * @returns {Promise<Workspace>} The same checkout, with what to tell the
 * reviewer
 */
export const integrateReview = async (context, workspace, job, remote) => {
  const { auth, history } = remote;
  const read = history?.view ?? workspace;
  const target = await currentTarget(context, read, job, auth);
  if (target) {
    await history?.add([target]);
    const reviewed = await prepareReview(context, read, job, { target, auth });
    const { reviewFiles, baseUpdate } = reviewed;
    return history ? { ...workspace, reviewFiles, baseUpdate } : reviewed;
  }
  // A review that only names a branch compares it with the default branch.
  // Without one, there is nothing more to load.
  let main = null;
  if (workspace.repoDir) {
    main = await resolveCommit(
      context,
      workspace.repoDir,
      'refs/remotes/origin/HEAD'
    );
  }
  if (main) {
    await history?.add([main]);
    await loadMerge(context, read, [main, 'HEAD'], auth).catch(() => {});
  }
  return workspace;
};
