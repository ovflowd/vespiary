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
 * @param {{baseRef:string|null,standIn?:string}} recorded - Target as the
 * primary recorded it, and the commit it sent with the lease for a branch the
 * host lacks
 * @param {Record<string,string>} [auth] - The job's git credential
 * @returns {Promise<string>} Its commit
 * @throws {PermanentJobError} When the host has no such branch or tag, and the
 * primary sent no commit for it
 */
const hostTarget = async (context, workspace, recorded, auth = {}) => {
  const { baseRef, standIn = '' } = recorded;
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
  if (objectId.test(standIn)) {
    return standIn;
  }
  const gone = baseRef
    ? `the host has no branch or tag ${baseRef}. Push it to the host again, then retry this review. Or queue the work again with a target the host has; a commit counts only by its full id`
    : 'the host names no default branch. Set one on the Git host, then retry this review';
  throw new PermanentJobError(`the target branch is gone: ${gone}`);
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

/** @param {WorkspaceContext} context - Trusted Git runner
 * @param {Workspace} workspace - Detached review of stacked work
 * @param {{options:GitOptions,start:string,target:string,merged:string}} at
 * - Where the work started and the branch below it stands
 * @param {Record<string,string>} [auth] - The job's git credential
 * @returns {ReturnType<typeof stackedChanges>} What it has to show */
const stackedReview = async (context, workspace, at, auth) => {
  const { options, start, target, merged } = at;
  const known = ['rev-parse', '--verify', '--quiet', `${start}^{commit}`];
  const there = await context.probe(known, options);
  if (there === null) {
    throw new PermanentJobError(
      `the start of this work is gone (${start}), so nobody can tell what is new. Rebase the work and request a review of the new commit.`
    );
  }
  await loadMerge(context, workspace, [start, merged], auth);
  // As for other work, the target says how files merge.
  const env = { ...options.env, GIT_ATTR_SOURCE: target };
  const own = await stackedChanges(context, { ...options, env }, start, target);
  return own;
};

/** @param {WorkspaceContext} context - Trusted Git runner
 * @param {Workspace} workspace - Detached review
 * @param {{options:GitOptions,reviewBase:string,checkReviewBase?:boolean,target:string,merged:string}} given
 * - The work's start, and where its target stands
 * @param {Record<string,string>} [auth] - The job's git credential
 * @returns {Promise<string>} What the diff of work that is not stacked starts at */
const reviewStart = async (context, workspace, given, auth) => {
  const { options, reviewBase, checkReviewBase, target, merged } = given;
  if (!objectId.test(reviewBase)) {
    return merged;
  }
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
  if (!loaded) {
    return merged;
  }
  // The target says how its files merge: the work could say `-merge` and keep
  // its own side, and so take a file out of what is up for review.
  const env = { ...options.env, GIT_ATTR_SOURCE: target };
  const at = { ...options, env };
  const start = await ownChanges(context, at, reviewBase, merged);
  return start;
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
   * @param {string} [input] - Text to pass on stdin
   * @returns {Promise<string>} Git output from the scratch review export.
   */
  const run = (args, input) => context.run(args, { ...options, input });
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
  const { reviewBase, checkReviewBase, reviewStacked } = job.metadata;
  const at = { options, target, merged };
  // Nothing of a stand-in has landed either, so it is stacked work too.
  const stacked = reviewStacked || target === job.standIn;
  if (stacked && objectId.test(reviewBase)) {
    const range = { ...at, start: reviewBase };
    const own = await stackedReview(context, workspace, range, auth);
    notes.push(...own.notes);
    return {
      ...workspace,
      reviewFiles: own.files,
      baseUpdate: notes.join(' '),
    };
  }
  const given = { ...at, reviewBase, checkReviewBase };
  const start = await reviewStart(context, workspace, given, auth);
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
    // Only the lease carries it: `metadata` can hold what a caller sent to an
    // older primary.
    const { standIn } = job;
    return hostTarget(context, workspace, { baseRef, standIn }, auth);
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
