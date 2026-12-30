/**
 * What a review's own repository names, and its checkout written again from it.
 */
import { lstat, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { resolveCommit } from './branches.mjs';
import { UNFINISHED } from './checkouts.mjs';
import { chmodNoFollow } from './files.mjs';
import { gitConfigEnv } from './git.mjs';
import { removeTree } from './remove-tree.mjs';
import {
  ATTRIBUTES,
  pointCheckout,
  showSubmodules,
  unhide,
} from './review-view.mjs';
import { ownEnv } from './verified-repo.mjs';
import { worktreeOptions } from './workspace-context.mjs';

/** @import { Workspace, WorkspaceContext } from './types.d.ts' */
/** @import { Copy } from './verified-repo.mjs' */

/**
 * Where the host has its branches, or the project's default branch.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {Workspace & { repoDir: string }} workspace - The review's checkout
 * @param {string | null | undefined} defaultBranch - Of the project
 * @returns {Promise<[string, string][]>} Each ref and its commit
 */
const branchesOf = async (context, { repoDir, remote }, defaultBranch) => {
  if (remote) {
    return [...(context.tips.get(repoDir) ?? [])];
  }
  if (!defaultBranch) {
    return [];
  }
  const name = `refs/heads/${defaultBranch}`;
  const tip = await resolveCommit(context, repoDir, name);

  return tip ? [[name, tip]] : [];
};

/**
 * Names what the review can look up: where the host has its branches, or the
 * default branch of one of the owner's folders. No tags: a job can make them.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {Copy} copy - The review's repository
 * @param {Workspace & { repoDir: string }} workspace - The review's checkout
 * @param {{ defaultBranch?: string | null }} project - Its project
 * @returns {Promise<void>}
 */
export const writeRefs = async (context, copy, workspace, project) => {
  const { defaultBranch } = project;
  const refs = await branchesOf(context, workspace, defaultBranch);
  if (!refs.length) {
    return;
  }
  // Git fails on a ref to what is not there.
  const found = await context.run(['cat-file', '--batch-check=%(objecttype)'], {
    cwd: copy.dir,
    env: ownEnv(context.env),
    input: refs.map(([, id]) => `${id}\n`).join(''),
  });
  const types = found.split('\n');
  const lines = refs
    .filter((_, i) => types[i] === 'commit')
    .map(([name, id]) => `${id} ${name}\n`);
  await writeFile(join(copy.dir, 'packed-refs'), lines.join(''));
};

/**
 * Writes the reviewed files anew, from the review's repository, and takes out
 * what hides some of them. Jobs can write an open checkout and lead the daemon
 * to other files while it writes or deletes there, so that one goes, and the
 * new one stays closed to them until the end.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {Workspace} workspace - The review's checkout
 * @param {Workspace} view - The same, read through its own repository
 * @returns {Promise<void>}
 */
export const checkOutAgain = async (context, workspace, view) => {
  const { root, baseCommit: head } = workspace;
  const { mode } = await lstat(root);
  // Closed first: a job that keeps writing there could stop the removal, and
  // after a stop here the next attempt has to know that it may go.
  await chmodNoFollow(root, UNFINISHED);
  await removeTree(root);
  await mkdir(root, { mode: 0o700 });
  // As a new checkout: after a stop here the next attempt removes it.
  await chmodNoFollow(root, UNFINISHED);
  await pointCheckout(root, String(view.gitDir));

  const at = worktreeOptions(context, view);
  /**
   * @param {string[]} args - git's arguments
   * @param {string} [input] - Its stdin
   * @returns {Promise<string>} Its output
   */
  const run = (args, input) => context.run(args, { ...at, input });
  await writeFile(join(view.commonDir ?? '', 'info', 'attributes'), ATTRIBUTES);
  await run(['read-tree', String(head)]);
  // Every file is written, so Git LFS is asked for each of its own. The
  // review's repository has none: the project's has them, where the jail does
  // not hide it. One that is not found stays a pointer and stops nothing.
  const { env } = at;
  /** @type {[string, string][]} */
  const storage = context.isolated
    ? []
    : [['lfs.storage', join(String(workspace.commonDir), 'lfs')]];
  await context.run(['checkout-index', '-f', '-u', '-a'], {
    ...at,
    env: {
      ...env,
      ...gitConfigEnv(storage, Number(env?.GIT_CONFIG_COUNT ?? 0)),
      GIT_LFS_SKIP_DOWNLOAD_ERRORS: '1',
    },
  });
  const hidden = await unhide(
    (args, input) => context.run(args, { ...at, input, encoding: 'latin1' }),
    root
  );
  // The daemon reads the checkout through its own registration too. Its index
  // still has the sizes of the first files, and an older Git calls a file of
  // another size changed without reading it.
  const own = worktreeOptions(context, { ...workspace, pinned: true });
  await context.run(['read-tree', String(head)], own);
  if (hidden) {
    await context.run(['update-index', '--skip-worktree', '-z', '--stdin'], {
      ...own,
      input: hidden,
    });
  }
  await showSubmodules(run, join(view.commonDir ?? '', 'config'), String(head));
  await chmodNoFollow(root, mode & 0o7777);
};
