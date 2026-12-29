import { basename, dirname, join } from 'node:path';

import { pathExists } from '#core/file-entry.mjs';

import { chooseBranch, resolveBase, resolveCommit } from './branches.mjs';
import { retainedCheckoutBase, saveCheckoutBase } from './checkout-base.mjs';
import {
  addCheckout,
  dropDeletedCheckouts,
  dropUnfinished,
  refuseUsed,
  takeBack,
} from './checkouts.mjs';
import { loadFiles, mkdirShared } from './clone.mjs';
import { PermanentJobError } from './errors.mjs';
import { commitById } from './git.mjs';
import { isIntegration } from './integration-job.mjs';
import { retainedBranch } from './own-branch.mjs';
import { hasChanges } from './stage-files.mjs';

export { syncClone, loadFiles, locateFolder, commonDirOf } from './clone.mjs';

/** @import { Job } from '#services/types.d.ts' */
/**
 * @import {
 *   AddedWorktree,
 *   WorkspaceContext,
 *   WorktreeRequest,
 * } from './types.d.ts'
 */

/**
 * The branch an existing worktree has checked out.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {WorktreeRequest} request - The worktree
 * @param {string} gitDir - The worktree's own git dir
 * @returns {Promise<string | null>} The branch, or null when it is detached
 */
const checkedOutBranch = async (context, request, gitDir) => {
  const { worktree, commonDir } = request;
  const branch = await context.probe(
    ['symbolic-ref', '--quiet', '--short', 'HEAD'],
    {
      cwd: worktree,
      env: context.worktreeEnv({ root: worktree, commonDir, gitDir }),
    }
  );

  return branch?.trim() || null;
};

/**
 * Reject missing objects and symbolic names before using a recorded commit.
 *
 * @param {WorkspaceContext} context - Git runner
 * @param {string} repoDir - Repository
 * @param {unknown} value - Recorded object ID
 * @returns {Promise<string>} Verified commit
 */
const recordedCommit = async (context, repoDir, value) => {
  if (
    typeof value === 'string' &&
    /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value)
  ) {
    const resolved = await resolveCommit(context, repoDir, value);
    if (resolved === value) {
      return value;
    }
  }
  throw new PermanentJobError(
    `recorded commit ${String(value)} unavailable on this node`
  );
};

/**
 * @param {Job} job - Job being prepared
 * @returns {boolean} Whether the destination must be fresh
 */
const isFix = job => Boolean(job.metadata?.fixOf || job.metadata?.fixBranch);

/** Integrations queued before the upgrade are still marked as fixes.
 * @param {Job} job - Job being prepared
 * @returns {boolean}
 * False when an ordinary fix must start from its existing work.
 */
const startsAtBase = job => !isFix(job) || isIntegration(job);

/**
 * Starts a continuation from the source tip unless the base already
 * includes it. A pruned branch can still have a recorded commit.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {WorktreeRequest} request - The job and repository
 * @param {string|null} base - Current base commit, or null to verify only source ancestry
 * @returns {Promise<string>} The starting commit
 */
const continuationStart = async (context, request, base) => {
  const { job, repoDir, remote } = request;
  const { fixBranch, fixCommit } = job.metadata ?? {};
  if (base && startsAtBase(job)) {
    return base;
  }

  let tip = null;
  if (fixCommit !== undefined) {
    tip = await recordedCommit(context, repoDir, fixCommit);
  }
  const namespaces = remote
    ? ['refs/heads', 'refs/remotes/origin']
    : ['refs/heads'];
  for (const namespace of namespaces) {
    if (!fixBranch) {
      break;
    }
    const candidate = await resolveCommit(
      context,
      repoDir,
      `${namespace}/${fixBranch}`
    );
    if (!candidate) {
      continue;
    }
    if (tip) {
      const older = await context.probe(
        ['merge-base', '--is-ancestor', candidate, tip],
        context.at(repoDir)
      );
      if (older !== null) {
        continue;
      }
      const newer = await context.probe(
        ['merge-base', '--is-ancestor', tip, candidate],
        context.at(repoDir)
      );
      if (newer === null) {
        throw new PermanentJobError(
          `divergent history for ${fixBranch}: ${tip} and ${candidate}`
        );
      }
    }
    tip = candidate;
  }
  if (!tip) {
    throw new PermanentJobError(`cannot find the reviewed branch ${fixBranch}`);
  }
  if (!base) {
    return tip;
  }
  const landed = await context.probe(
    ['merge-base', '--is-ancestor', tip, base],
    context.at(repoDir)
  );

  return landed === null ? tip : base;
};

/**
 * Adds a read-write worktree on the job's branch: the existing local branch,
 * else a new one from the remote branch of that name or from the base commit.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {WorktreeRequest} request - The job, repository and worktree
 * @param {string} baseCommit - The job's base
 * @returns {Promise<string>} The branch
 */
const addBranchWorktree = async (context, request, baseCommit) => {
  const { job, repoDir, worktree, remote, auth } = request;
  let branchJob = job;
  // Older queued jobs can still request a retained worktree's branch.
  if (job.branch && !isFix(job)) {
    const trees = await context.run(
      ['worktree', 'list', '--porcelain'],
      context.at(repoDir)
    );
    if (trees.split('\n').includes(`branch refs/heads/${job.branch}`)) {
      branchJob = {
        ...job,
        branch: null,
        metadata: { ...job.metadata, fixBranch: job.branch },
      };
    }
  }
  const branch = await chooseBranch(context, branchJob, { repoDir, remote });
  const local = await resolveCommit(context, repoDir, `refs/heads/${branch}`);
  let upstream = null;
  if (remote) {
    upstream = await resolveCommit(
      context,
      repoDir,
      `refs/remotes/origin/${branch}`
    );
  }

  if ((local || upstream) && isFix(branchJob)) {
    throw new PermanentJobError(`fix destination ${branch} is occupied`);
  }

  let start = upstream ?? baseCommit;
  if (!local && !upstream) {
    start = await continuationStart(
      context,
      { ...request, job: branchJob },
      baseCommit
    );
  }
  await loadFiles(context, repoDir, [local ?? start, baseCommit], auth);
  if (local) {
    await refuseUsed(context, request, branch);
  }
  const args = local
    ? [worktree, branch]
    : ['-b', branch, worktree, commitById(start)];
  await addCheckout(context, request, args);

  return branch;
};

/**
 * @param {WorkspaceContext} context - Git runner
 * @param {WorktreeRequest} request - Job workspace
 */
const prepareDirectory = async (context, request) => {
  await mkdirShared(context, dirname(request.worktree));
  await dropDeletedCheckouts(context, request);
};

/**
 * @param {WorkspaceContext} context - Git runner
 * @param {WorktreeRequest} request - Job workspace
 * @param {string} baseCommit - Verified object ID
 * @param {unknown[]} [compared] - Commits the job compares it with
 */
const addDetached = async (context, request, baseCommit, compared = []) => {
  const { worktree, repoDir, auth } = request;
  await prepareDirectory(context, request);
  // The host may have dropped a compared commit since, after a force push.
  await loadFiles(context, repoDir, [baseCommit, ...compared], auth).catch(() =>
    loadFiles(context, repoDir, [baseCommit], auth)
  );
  const start = commitById(baseCommit);
  await addCheckout(context, request, ['--detach', worktree, start]);
};

/**
 * Verify the retained checkout belongs to the same job before reusing a branch.
 *
 * @param {WorkspaceContext} context - Git runner
 * @param {WorktreeRequest} request - Job workspace
 * @param {AddedWorktree} retained - Retained worktree
 */
const verifyFixRetry = async (
  context,
  request,
  { branch, gitDir, baseCommit }
) => {
  const { job, worktree, commonDir } = request;
  const options = {
    cwd: worktree,
    env: context.worktreeEnv({ root: worktree, commonDir, gitDir }),
  };
  const actual = await context.run(
    ['rev-parse', '--absolute-git-dir'],
    options
  );
  let start;
  if (isIntegration(job)) {
    start = baseCommit;
  } else if (job.metadata.fixCommit !== undefined) {
    start = await recordedCommit(
      context,
      request.repoDir,
      job.metadata.fixCommit
    );
  } else {
    start = await continuationStart(context, request, null);
  }
  const contains = await context.probe(
    ['merge-base', '--is-ancestor', start, 'HEAD'],
    options
  );
  if (
    !branch ||
    branch !== job.branch ||
    actual.trim() !== gitDir ||
    contains === null
  ) {
    throw new PermanentJobError('cannot verify retained fix worktree');
  }
};

/**
 * Adds the job's worktree, or reuses the one an earlier attempt left. Read-only
 * jobs get a detached one.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {WorktreeRequest} request - The job, repository and worktree
 * @returns {Promise<AddedWorktree>} The branch, base commit and git dir
 */
export const addWorktree = async (context, request) => {
  const { job, worktree, commonDir } = request;
  const gitDir = join(commonDir, 'worktrees', basename(worktree));
  await dropUnfinished(request);
  const existing = await pathExists(join(worktree, '.git'));
  // Only a recorded commit pins a review. Reviews queued by an earlier
  // release, or of work that recorded no commit, start from their base ref.
  const pinned =
    job.kind === 'review' && typeof job.metadata?.reviewCommit === 'string';
  if (pinned) {
    return pinnedReview(context, request, gitDir, existing);
  }
  let saved;
  if (existing) {
    saved = await retainedCheckoutBase(context, request, gitDir);
  }
  const base = await worktreeBase(context, request, saved);
  const { baseCommit, checkedOutBase } = base;
  if (isSeriesContinuation(job)) {
    return seriesCheckout(context, request, base, { gitDir, existing });
  }
  if (existing) {
    return reuseCheckout(context, request, gitDir, base);
  }

  let branch = null;
  if (job.mode === 'ro') {
    await addDetached(context, request, baseCommit);
  } else {
    await prepareDirectory(context, request);
    branch = await addBranchWorktree(context, request, baseCommit);
  }
  return saveCheckoutBase(context, request, {
    branch,
    baseCommit,
    checkedOutBase,
    created: true,
    gitDir,
  });
};

/** @typedef {Pick<AddedWorktree,'baseCommit'|'checkedOutBase'> & {branch?:string|null}} WorktreeBase */

/** @param {WorkspaceContext} context - Git runner
 * @param {WorktreeRequest} request - Job checkout
 * @param {WorktreeBase} [saved] - Base recorded for this worktree
 * @returns {Promise<WorktreeBase>} Recorded base or the best available checkout source */
async function worktreeBase(context, request, saved) {
  if (saved) {
    return saved;
  }
  return resolveBase(context, request.repoDir, {
    baseRef: request.job.baseRef,
    remote: request.remote,
  });
}

/** @param {Job} job - Job being prepared
 * @returns {boolean} Whether to use a private checkout of a review series */
const isSeriesContinuation = job =>
  Boolean(job.autopilot) &&
  job.createdBy === 'review-autopilot' &&
  job.mode === 'rw' &&
  Boolean(job.branch && job.branch === job.metadata.fixBranch);

/** @param {WorkspaceContext} context - Git runner
 * @param {WorktreeRequest} request - Review-series checkout
 * @param {WorktreeBase} base - Recorded or freshly resolved base
 * @param {{gitDir:string,existing:boolean}} checkout - The Git registration and whether it is retained
 * @returns {Promise<AddedWorktree>} Detached checkout that publishes to the series branch */
async function seriesCheckout(context, request, base, { gitDir, existing }) {
  const { job, repoDir } = request;
  // The original worktree can still own the local ref.
  const tip = await recordedCommit(context, repoDir, job.metadata.fixCommit);
  const added = {
    branch: job.branch,
    baseCommit: base.baseCommit,
    checkedOutBase: base.checkedOutBase,
    created: !existing,
    gitDir,
  };
  if (!existing) {
    await addDetached(context, request, tip, [base.baseCommit]);
    return saveCheckoutBase(context, request, added);
  }
  const actual = await checkedOutBranch(context, request, gitDir);
  if (actual) {
    throw new PermanentJobError('Expected detached continuation');
  }
  await verifyFixRetry(context, request, { ...added, baseCommit: tip });
  return {
    ...added,
    checkedOutBase:
      base.branch === job.branch ? base.checkedOutBase : undefined,
  };
}

/** @param {WorkspaceContext} context - Git runner
 * @param {WorktreeRequest} request - Retained job checkout
 * @param {string} gitDir - Its Git registration
 * @param {WorktreeBase} base - Checkout base evidence
 * @returns {Promise<AddedWorktree>} The verified retained checkout */
async function reuseCheckout(context, request, gitDir, base) {
  const { job } = request;
  const named = await checkedOutBranch(context, request, gitDir);
  const branch = await takeBack(context, request, gitDir, named);
  const retained = {
    branch,
    baseCommit: base.baseCommit,
    checkedOutBase: base.branch === branch ? base.checkedOutBase : undefined,
    created: false,
    gitDir,
  };
  if (isFix(job)) {
    await verifyFixRetry(context, request, retained);
  }
  return context.isolated
    ? { ...retained, branch: retainedBranch(job, branch) }
    : retained;
}

/** @param {WorkspaceContext} context - Git runner
 * @param {WorktreeRequest} request - Job checkout
 * @param {string} gitDir - Private git directory
 * @param {boolean} existing - Retained attempt
 * @returns {Promise<{ branch: string | null; baseCommit: string; created: boolean; gitDir: string; reviewFiles: string[] | undefined; }>}
 * The pinned branch, its base, and the evidence collected for review.
 */
const pinnedReview = async (context, request, gitDir, existing) => {
  const { job, repoDir, commonDir, worktree } = request;

  const baseCommit = await recordedCommit(
    context,
    repoDir,
    job.metadata?.reviewCommit
  );
  if (!existing) {
    await addDetached(context, request, baseCommit, [job.metadata?.reviewBase]);
  }
  const branch = await checkedOutBranch(context, request, gitDir);
  const options = {
    cwd: worktree,
    env: context.worktreeEnv({ root: worktree, commonDir, gitDir }),
  };
  const head = await context.run(['rev-parse', 'HEAD'], options);
  if (branch || head.trim() !== baseCommit) {
    throw new PermanentJobError(`expected detached review at ${baseCommit}`);
  }
  if (existing) {
    const changed = await hasChanges(context, options, [
      '--untracked-files=no',
    ]);
    if (changed) {
      throw new PermanentJobError('retained review has tracked changes');
    }
  }
  const reviewFiles = await reviewPaths(
    job.metadata?.reviewBase,
    baseCommit,
    args => context.run(args, options)
  );
  return { branch, baseCommit, created: !existing, gitDir, reviewFiles };
};

/** @param {unknown} base - Review comparison base
 * @param {string} head - Verified checkout
 * @param {(args:string[])=>Promise<string>} run - Git in the review workspace
 * @returns {Promise<string[] | undefined>}
 * Undefined when there is no recorded path list.
 */
export async function reviewPaths(base, head, run) {
  if (
    typeof base !== 'string' ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base)
  ) {
    return;
  }
  const paths = await run([
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--name-only',
    '-z',
    base,
    head,
    '--',
  ]).catch(() => '');
  if (paths.endsWith('\0')) {
    return paths.slice(0, -1).split('\0');
  }
}
