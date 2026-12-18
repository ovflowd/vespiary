import { mkdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import { pathExists } from '#core/fs.mjs';

import { chooseBranch, resolveBase, resolveCommit } from './branches.mjs';
import { GIT_TIMEOUTS } from './constants.mjs';
import { chmodNoFollow } from './files.mjs';
import { lockDown } from './repo-guard.mjs';

/** @import { Project } from '#services/types.d.ts' */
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
 * A blobless clone may fetch missing files during worktree creation.
 * @param {WorkspaceContext} context - The workspace context
 * @param {WorktreeRequest} request - The worktree and its fetch credential
 */
const checkoutOptions = (context, { repoDir, auth }) => {
  const at = context.at(repoDir, GIT_TIMEOUTS.worktreeAdd);
  return { ...at, env: { ...at.env, ...auth } };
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
  const branch = await chooseBranch(context, job, { repoDir, remote });
  const local = await resolveCommit(context, repoDir, `refs/heads/${branch}`);
  let upstream = null;
  if (remote) {
    upstream = await resolveCommit(
      context,
      repoDir,
      `refs/remotes/origin/${branch}`
    );
  }

  const start = upstream ? `refs/remotes/origin/${branch}` : baseCommit;
  const args = local
    ? ['worktree', 'add', worktree, branch]
    : ['worktree', 'add', '-b', branch, worktree, start];
  await context.run(args, checkoutOptions(context, request));

  return branch;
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
  const baseCommit = await resolveBase(context, repoDir, {
    baseRef: job.baseRef,
    remote,
  });
  const gitDir = join(commonDir, 'worktrees', basename(worktree));
  const existing = await pathExists(join(worktree, '.git'));
  if (existing) {
    const branch = await checkedOutBranch(context, request, gitDir);

    return { branch, baseCommit, created: false, gitDir };
  }

  await mkdirShared(context, dirname(worktree));
  // A worktree directory deleted by hand leaves a stale registration that
  // blocks `worktree add`.
  await context.probe(['worktree', 'prune'], context.at(repoDir));

  if (job.mode === 'ro') {
    await context.run(
      ['worktree', 'add', '--detach', worktree, baseCommit],
      checkoutOptions(context, request)
    );

    return { branch: null, baseCommit, created: true, gitDir };
  }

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
