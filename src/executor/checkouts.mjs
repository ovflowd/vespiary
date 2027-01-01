import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rename, rmdir } from 'node:fs/promises';
import { basename, join } from 'node:path';

import { VespiaryError } from '#core/errors.mjs';
import { isNotFound } from '#core/file-entry.mjs';
import { lstatOrNull } from '#core/fs.mjs';

import { resolveCommit } from './branches.mjs';
import {
  checkoutAtWork,
  dropGone,
  dropNew,
  keepList,
  makeNew,
  moveEntry,
  moveForeignList,
} from './checkout-list.mjs';
import { GIT_TIMEOUTS } from './constants.mjs';
import { PermanentJobError } from './errors.mjs';
import { chmodNoFollow } from './files.mjs';
import { commitById } from './git.mjs';
import { refusedBranch, retainedBranch } from './own-branch.mjs';
import { removeTree } from './remove-tree.mjs';

export { isOwnList } from './checkout-list.mjs';

/** @import { CommandResult } from '#core/types.d.ts' */
/** @import { WorkspaceContext, WorktreeRequest } from './types.d.ts' */

/**
 * Refuses a branch that another checkout has. Isolated, git is not shown the
 * others while it fills a new one, so this says what git would.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {{ repoDir: string, commonDir: string }} place - The repository
 * @param {string} branch - The branch
 * @returns {Promise<void>}
 */
export const refuseUsed = async (context, { repoDir, commonDir }, branch) => {
  if (!context.isolated) {
    return;
  }

  const list = await context.run(
    ['worktree', 'list', '--porcelain', '-z'],
    context.at(repoDir)
  );
  const checkouts = list.split('\0\0').map(entry => entry.split('\0'));
  const holder = checkouts.find(lines =>
    lines.includes(`branch refs/heads/${branch}`)
  );
  const atWork = await checkoutAtWork(commonDir, branch);
  const user = holder?.[0].replace(/^worktree /, '') ?? atWork;
  if (user) {
    throw new VespiaryError(
      'E_INTERNAL',
      `git worktree failed: fatal: '${branch}' is already used by worktree at '${user}'`
    );
  }
};

/**
 * Puts the checkout that an earlier attempt left back on the branch of its job, if
 * it is on one that takes none of the job's work. Its files stay as they are.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {WorktreeRequest} request - The job and its checkout
 * @param {string} gitDir - The checkout's own git dir
 * @param {string | null} named - The branch that it is on
 * @returns {Promise<string | null>} The branch that it is on now
 */
export const takeBack = async (context, request, gitDir, named) => {
  const { job, repoDir, worktree, commonDir } = request;
  const branch = retainedBranch(job, named);
  if (!context.isolated || branch === null) {
    return named;
  }
  const options = {
    cwd: worktree,
    env: context.worktreeEnv({ root: worktree, commonDir, gitDir }),
  };
  const head = await context.run(['symbolic-ref', 'HEAD'], options);
  /** @returns {Promise<CommandResult>} All checkouts */
  const list = async () => {
    const stdout = await context.run(
      ['worktree', 'list', '--porcelain', '-z'],
      context.at(repoDir)
    );
    return { code: 0, stdout, stderr: '' };
  };
  const refused = await refusedBranch(
    { common: commonDir, root: worktree, ref: head.trim(), branch },
    list
  );
  if (!refused) {
    return named;
  }
  if (!refused.back) {
    throw refused.error;
  }
  const own = `refs/heads/${branch}`;
  const tip = await resolveCommit(context, repoDir, own);
  let on = null;
  if (tip !== null) {
    await context.run(['symbolic-ref', 'HEAD', own], options);
    // A job can have made its branch a name for another one.
    on = await context.run(['symbolic-ref', 'HEAD'], options);
  }
  if (on?.trim() !== own) {
    throw new PermanentJobError(
      'the branch of the job is gone or leads to another one. Queue the job again as a new one'
    );
  }
  return branch;
};

/**
 * The modes of a checkout until git is done with it. No other folder has them, so
 * they also say that no job had it yet.
 */
export const UNFINISHED = 0o3700;

/**
 * Whether the start that made a checkout was cut off.
 *
 * @param {string} worktree - Its folder, which only the daemon can replace
 * @returns {Promise<boolean>} False for one that a job had
 */
export const isUnfinished = async worktree => {
  const info = await lstatOrNull(worktree);

  return Boolean(info?.isDirectory() && (info.mode & 0o7777) === UNFINISHED);
};

/**
 * Deletes what is left of a start that was cut off or failed.
 *
 * @param {{ commonDir: string, worktree: string }} place - The repository and
 * the checkout's folder
 * @returns {Promise<void>}
 */
export const dropUnfinished = async ({ commonDir, worktree }) => {
  const unfinished = await isUnfinished(worktree);
  if (unfinished) {
    // Last the checkout, which says that there is something to delete.
    await dropNew(commonDir, basename(worktree));
    await removeTree(worktree);
  }
};

/**
 * Makes the folder of a new checkout, closed to jobs.
 *
 * @param {string} worktree - The folder
 * @returns {Promise<void>}
 */
const makeUnfinished = async worktree => {
  // An empty one is left of a start that was cut off here.
  await rmdir(worktree).catch(() => {});
  await mkdir(worktree, { mode: 0o700 }).catch(error => {
    throw error.code === 'EEXIST'
      ? new VespiaryError(
          'E_INTERNAL',
          `git worktree failed: fatal: '${worktree}' already exists`
        )
      : error;
  });
  // New folders in it get its group.
  await chmodNoFollow(worktree, UNFINISHED);
};

/**
 * Fills a new checkout. Isolated, its folder is made first, for the jail shows
 * git only folders that exist, and stays closed to jobs until git is done. So
 * does the entry that git makes for it: git writes to it and deletes it by its
 * path, and in the list a job could put a link there.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {{ repoDir: string, commonDir: string, worktree: string }} place - The
 * repository and the checkout's folder
 * @param {string[]} args - What `git worktree add` gets
 * @returns {Promise<void>}
 */
export const addCheckout = async (context, place, args) => {
  const { repoDir, commonDir, worktree } = place;
  const command = ['worktree', 'add', ...args];
  const at = context.at(repoDir, GIT_TIMEOUTS.worktreeAdd);
  if (!context.isolated) {
    await context.run(command, at);
    return;
  }

  await makeUnfinished(worktree);
  const name = basename(worktree);
  try {
    const list = await makeNew(commonDir, name);
    if (list) {
      // A folder that is a linked worktree has its repository from the list.
      const env = { ...at.env, GIT_DIR: commonDir, GIT_COMMON_DIR: commonDir };
      await context.run(command, { ...at, env, list });
      await moveEntry(commonDir, join(list, name));
      await dropNew(commonDir, name);
    } else {
      await context.run(command, at);
    }
  } catch (error) {
    await dropUnfinished(place).catch(() => {});
    throw error;
  }
  await chmodNoFollow(worktree, 0o2770);
};

/**
 * Git keeps the branch it made for a checkout that then failed. A fix job takes
 * no branch that is there, so its next try would fail for good.
 *
 * @param {WorkspaceContext} context - Git runner
 * @param {WorktreeRequest} request - Job workspace
 * @param {string} branch - The branch to make
 * @param {string} start - Where it begins
 */
export const addNewBranch = async (context, request, branch, start) => {
  const at = context.at(request.repoDir);
  const ref = `refs/heads/${branch}`;
  // Also one whose commit cannot be read, which stays.
  const there = await context.probe(
    ['rev-parse', '--verify', '--quiet', ref],
    at
  );
  const args = ['-b', branch, request.worktree, commitById(start)];
  try {
    await addCheckout(context, request, args);
  } catch (error) {
    if (there === null) {
      await context.probe(['update-ref', '--no-deref', '-d', ref, start], at);
    }
    throw error;
  }
};

/**
 * Drops the registration of checkouts whose folder was deleted, which would
 * block a new one of the same name or branch. Isolated, git is not asked: it
 * deletes the folder that an entry names or leads to, and agents write those. The
 * daemon deletes the entry itself and follows no link.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {{ repoDir: string, commonDir: string }} place - The repository
 * @returns {Promise<void>}
 */
export const dropDeletedCheckouts = async (context, { repoDir, commonDir }) => {
  if (!context.isolated) {
    await context.probe(['worktree', 'prune'], context.at(repoDir));
    return;
  }

  await keepList(commonDir);
  const list = join(commonDir, 'worktrees');
  const names = await readdir(list);
  for (const name of names) {
    const path = join(list, name);
    try {
      await dropGone(path);
    } catch (error) {
      // What a job left there stops no other job.
      context.log.warn(
        { path, err: error },
        'could not drop an old checkout from a repository'
      );
    }
  }
};

/**
 * Moves away what a job made in a clone where only the daemon does: a list of
 * checkouts, and a `commondir`, of which a clone has none. Git's worktree helper
 * can follow a stray redirect even when its parent is pinned.
 *
 * @param {string} repoDir - The clone's folder
 * @returns {Promise<void>}
 */
export const moveForeign = async repoDir => {
  const commonDir = join(repoDir, '.git');
  await moveForeignList(commonDir);
  await keepList(commonDir);

  const redirect = join(commonDir, 'commondir');
  try {
    await rename(redirect, join(repoDir, `commondir-${randomUUID()}`));
  } catch (error) {
    if (!isNotFound(error)) {
      throw error;
    }
  }
};
