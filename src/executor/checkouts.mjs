import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rename, rmdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';

import { pathExists } from '#core/fs.mjs';

import { GIT_TIMEOUTS } from './constants.mjs';
import { chmodNoFollow } from './files.mjs';
import { openFolder } from './tracking-refs.mjs';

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
 * block a new one of the same name or branch. In the jail git sees one checkout
 * at most and would take all others for deleted, so `git worktree prune` is only
 * for a daemon without it.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {string} repoDir - The repository
 * @returns {Promise<void>}
 */
export const dropDeletedCheckouts = async (context, repoDir) => {
  const at = context.at(repoDir);
  if (!context.isolated) {
    await context.probe(['worktree', 'prune'], at);
    return;
  }

  const list = await context.probe(
    ['worktree', 'list', '--porcelain', '-z'],
    at
  );
  // The first one is the repository itself.
  const entries = (list ?? '').split('\0\0').slice(1);
  for (const entry of entries) {
    const lines = entry.split('\0');
    const path = lines[0].replace(/^worktree /, '');
    const found = await pathExists(join(path, '.git'));
    const locked = lines.some(line => /^locked\b/.test(line));
    if (path !== lines[0] && !found && !locked) {
      await context.probe(['worktree', 'remove', '--force', '--', path], at);
    }
  }
};

/**
 * Drops links from a clone's list of checkouts. Git never makes any there, and
 * when it tidies the list it deletes what is in the folder behind one.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {string} repoDir - The shared clone
 * @returns {Promise<void>}
 */
export const dropLinkedCheckouts = async (context, repoDir) => {
  await using stack = new AsyncDisposableStack();
  const gitDir = await openFolder(stack, join(repoDir, '.git', '.'));
  if (!gitDir) {
    return;
  }

  const list = await openFolder(stack, join(gitDir, 'worktrees'));
  if (!list) {
    return;
  }

  const entries = await readdir(list, { withFileTypes: true });
  for (const entry of entries.filter(found => found.isSymbolicLink())) {
    try {
      await unlink(join(list, entry.name));
      context.log.warn(
        { repoDir, name: entry.name },
        'removed a link from the checkouts of a clone'
      );
    } catch (error) {
      // A job can have put something else there. That stops no other job.
      context.log.warn(
        { repoDir, name: entry.name, err: error },
        'could not remove a link from the checkouts of a clone'
      );
    }
  }
};

/**
 * Moves a `commondir` out of a clone, which has none of its own. Git's worktree
 * helper can follow a stray redirect even when its parent is pinned.
 *
 * @param {string} repoDir - The clone's folder
 * @returns {Promise<void>}
 */
export const moveRedirect = async repoDir => {
  const redirect = join(repoDir, '.git', 'commondir');
  try {
    await rename(redirect, join(repoDir, `commondir-${randomUUID()}`));
  } catch (error) {
    if (/** @type {any} */ (error).code !== 'ENOENT') {
      throw error;
    }
  }
};
