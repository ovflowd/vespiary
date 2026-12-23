import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rename, rmdir } from 'node:fs/promises';
import { join } from 'node:path';

import { dropGone, keepList, moveForeignList } from './checkout-list.mjs';
import { GIT_TIMEOUTS } from './constants.mjs';
import { chmodNoFollow } from './files.mjs';

export { isOwnList } from './checkout-list.mjs';

/** @import { WorkspaceContext } from './types.d.ts' */

/**
 * Fills a new checkout. Isolated, its folder is made first, for the jail shows
 * git only folders that exist, and stays closed to jobs until git is done.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {{ repoDir: string, worktree: string }} place - The repository and
 * the checkout's folder
 * @param {string[]} args - What `git worktree add` gets
 * @returns {Promise<void>}
 */
export const addCheckout = async (context, { repoDir, worktree }, args) => {
  /** @returns {Promise<string>} git's output */
  const add = () =>
    context.run(
      ['worktree', 'add', ...args],
      context.at(repoDir, GIT_TIMEOUTS.worktreeAdd)
    );
  if (!context.isolated) {
    await add();
    return;
  }

  await mkdir(worktree, { mode: 0o700 }).catch(error => {
    // An empty folder is left of an attempt that failed here.
    if (error.code !== 'EEXIST') {
      throw error;
    }
  });
  // New folders in it get its group.
  await chmodNoFollow(worktree, 0o2700);
  try {
    await add();
  } catch (error) {
    await rmdir(worktree).catch(() => {});
    throw error;
  }
  await chmodNoFollow(worktree, 0o2770);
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
    if (/** @type {any} */ (error).code !== 'ENOENT') {
      throw error;
    }
  }
};
