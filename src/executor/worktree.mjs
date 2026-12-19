import { mkdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import { invalid } from '#core/errors.mjs';
import { pathExists } from '#core/fs.mjs';
import { safeSource } from '#git/remote.mjs';

import { chooseBranch, resolveBase, resolveCommit } from './branches.mjs';
import { GIT_TIMEOUTS } from './constants.mjs';
import { PermanentJobError } from './errors.mjs';
import { chmodNoFollow } from './files.mjs';
import { lockDown } from './repo-guard.mjs';

/** @import { Job, Project } from '#services/types.d.ts' */
/**
 * @import {
 *   AddedWorktree,
 *   WorkspaceContext,
 *   WorktreeRequest,
 * } from './types.d.ts'
 */

/**
 * Creates a directory the daemon owns; isolated, the agent's group may pass
 * through it.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {string} dir - The directory
 * @returns {Promise<void>}
 */
const mkdirShared = async (context, dir) => {
  await mkdir(dir, { recursive: true, mode: 0o700 });

  if (context.isolated) {
    await chmodNoFollow(dir, 0o710);
  }
};

/**
 * Clones a git project's source into its shared clone, or fetches it when the
 * clone exists.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {Project} project - A `git` project
 * @param {Record<string, string>} [auth] - The job's git credential, as
 * environment for the commands that reach the remote
 * @returns {Promise<string>} The shared clone's directory
 */
export const syncClone = async (context, project, auth = {}) => {
  if (!safeSource(project.source)) {
    throw invalid('use a credential-free Git URL');
  }
  const { isolated, env } = context;
  const repoDir = context.paths.repo(project.name);
  const commonDir = join(repoDir, '.git');
  context.gitDirs.set(repoDir, commonDir);
  const cloned = await pathExists(commonDir);
  if (cloned) {
    // Isolated, the clone's own directory is closed to the group before git
    // runs in it: an agent could swap its `.git` for one it wrote.
    if (isolated) {
      await chmodNoFollow(repoDir, 0o750);
    }

    const url = await context.probe(
      ['remote', 'get-url', 'origin'],
      context.at(repoDir)
    );
    if (url !== null && url.trim() !== project.source) {
      await context.run(
        ['remote', 'set-url', 'origin', project.source],
        context.at(repoDir)
      );
    }

    const at = context.at(repoDir, GIT_TIMEOUTS.fetch);
    await context.run(['fetch', '--prune', 'origin'], {
      ...at,
      env: { ...at.env, ...auth },
    });
  } else {
    await mkdirShared(context, dirname(repoDir));
    // Blobless and without a checkout: worktrees fetch the blobs they need, the
    // shared clone stays small.
    const shared = isolated ? ['--config', 'core.sharedRepository=group'] : [];
    await context.run(
      [
        'clone',
        '--filter=blob:none',
        '--no-checkout',
        ...shared,
        '--',
        project.source,
        repoDir,
      ],
      { env: { ...env, ...auth }, timeoutMs: GIT_TIMEOUTS.clone }
    );

    if (isolated) {
      await chmodNoFollow(repoDir, 0o750);
    }
  }

  if (isolated) {
    await lockDown(context, commonDir);
  }

  return repoDir;
};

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

/**
 * Starts a continuation from the source tip unless the base already
 * includes it. A pruned branch can still have a recorded commit.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {WorktreeRequest} request - The job and repository
 * @param {string} base - Current base commit
 * @returns {Promise<string>} The starting commit
 */
const continuationStart = async (context, request, base) => {
  const { job, repoDir, remote } = request;
  const { fixBranch, fixCommit } = job.metadata ?? {};
  if (!isFix(job)) {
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
  const { job, repoDir, worktree, remote } = request;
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

  let start = upstream ? `refs/remotes/origin/${branch}` : baseCommit;
  if (!local && !upstream) {
    start = await continuationStart(
      context,
      { ...request, job: branchJob },
      baseCommit
    );
  }
  const args = local
    ? ['worktree', 'add', worktree, branch]
    : ['worktree', 'add', '-b', branch, worktree, start];
  await context.run(args, context.at(repoDir, GIT_TIMEOUTS.worktreeAdd));

  return branch;
};

/**
 * @param {WorkspaceContext} context - Git runner
 * @param {WorktreeRequest} request - Job workspace
 */
const prepareDirectory = async (context, { worktree, repoDir }) => {
  await mkdirShared(context, dirname(worktree));
  // A worktree directory deleted by hand leaves a stale registration that
  // blocks `worktree add`.
  await context.probe(['worktree', 'prune'], context.at(repoDir));
};

/**
 * @param {WorkspaceContext} context - Git runner
 * @param {WorktreeRequest} request - Job workspace
 * @param {string} baseCommit - Verified object ID
 */
const addDetached = async (context, request, baseCommit) => {
  const { worktree, repoDir } = request;
  await prepareDirectory(context, request);
  await context.run(
    ['worktree', 'add', '--detach', worktree, baseCommit],
    context.at(repoDir, GIT_TIMEOUTS.worktreeAdd)
  );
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
  const start = await continuationStart(context, request, baseCommit);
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
  const { job, repoDir, worktree, remote, commonDir } = request;
  const gitDir = join(commonDir, 'worktrees', basename(worktree));
  const existing = await pathExists(join(worktree, '.git'));
  // Only a recorded commit pins a review. Reviews queued by an earlier
  // release, or of work that recorded no commit, start from their base ref.
  const pinned =
    job.kind === 'review' && typeof job.metadata?.reviewCommit === 'string';
  if (pinned) {
    const baseCommit = await recordedCommit(
      context,
      repoDir,
      job.metadata?.reviewCommit
    );
    if (!existing) {
      await addDetached(context, request, baseCommit);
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
      const changes = await context.run(
        ['status', '--porcelain', '--untracked-files=no'],
        options
      );
      if (changes.trim()) {
        throw new PermanentJobError('retained review has tracked changes');
      }
    }
    return { branch, baseCommit, created: !existing, gitDir };
  }

  const baseCommit = await resolveBase(context, repoDir, {
    baseRef: job.baseRef,
    remote,
  });
  if (existing) {
    const branch = await checkedOutBranch(context, request, gitDir);
    const retained = { branch, baseCommit, created: false, gitDir };
    if (isFix(job)) {
      await verifyFixRetry(context, request, retained);
    }
    return retained;
  }

  if (job.mode === 'ro') {
    await addDetached(context, request, baseCommit);
    return { branch: null, baseCommit, created: true, gitDir };
  }

  await prepareDirectory(context, request);
  const branch = await addBranchWorktree(context, request, baseCommit);

  return { branch, baseCommit, created: true, gitDir };
};

/**
 * Where a path project lives in git: its repository's top level and the folder
 * below it. A folder outside any repository, or not tracked by the one it sits
 * in, is a plain folder.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {string} folder - The project's folder
 * @returns {Promise<{ toplevel: string, subdir: string } | null>} The location,
 * or null for a plain folder
 */
export const locateFolder = async (context, folder) => {
  const { env } = context;
  const location = await context.probe(
    ['rev-parse', '--show-toplevel', '--show-prefix'],
    { cwd: folder, env }
  );
  const [toplevel = '', below = ''] = location?.split('\n') ?? [];
  if (!toplevel) {
    return null;
  }

  const subdir = below.replace(/\/$/, '');
  if (subdir) {
    const tracked = await context.probe(
      ['rev-parse', '--verify', '--quiet', `HEAD:${subdir}`],
      { cwd: toplevel, env }
    );
    if (!tracked?.trim()) {
      return null;
    }
  }

  return { toplevel, subdir };
};

/**
 * The shared git dir of the repository a directory is in.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {string} dir - A directory in the repository
 * @returns {Promise<string>} The absolute common git dir
 */
export const commonDirOf = async (context, dir) => {
  const out = await context.run(
    ['rev-parse', '--path-format=absolute', '--git-common-dir'],
    { cwd: dir, env: context.env }
  );

  return out.trim();
};
