import { join } from 'node:path';

import { writeJsonAtomic } from '#core/atomic-write.mjs';
import { lstatOrNull, readJson } from '#core/fs.mjs';

import { stateDir } from './state.mjs';

/** @import { Paths } from '#core/types.d.ts' */
/** @import { AddedWorktree, WorkspaceContext, WorktreeRequest } from './types.d.ts' */

/** @param {Paths} paths - Executor's paths
 * @param {string} jobId - Checkout owner
 * @returns {string} Evidence that survives the cleanup of an attempt */
export const checkoutBaseFile = (paths, jobId) =>
  join(stateDir(paths), `${jobId}.checkout`);

/** @param {string} path - Worktree or its Git registration
 * @returns {Promise<string|undefined>} Identity that changes on replacement */
async function directoryId(path) {
  const stat = await lstatOrNull(path);
  if (stat?.isDirectory()) {
    return JSON.stringify([path, stat.dev, stat.ino, stat.birthtimeMs]);
  }
}

/** @param {WorkspaceContext} context - Executor and verified repository source
 * @param {WorktreeRequest} request - Job and checkout
 * @param {AddedWorktree} added - Fresh checkout with its resolved base
 * @returns {Promise<AddedWorktree>} The checkout */
export async function saveCheckoutBase(context, request, added) {
  const source = context.sources.get(request.repoDir);
  if (request.remote && source && added.checkedOutBase) {
    const worktree = await directoryId(request.worktree);
    const registration = await directoryId(added.gitDir);
    if (worktree && registration) {
      await writeJsonAtomic(checkoutBaseFile(context.paths, request.job.id), {
        source,
        worktree,
        registration,
        ref: request.job.baseRef,
        branch: added.branch,
        baseCommit: added.baseCommit,
        checkedOutBase: added.checkedOutBase,
      });
    }
  }
  return added;
}

/** @param {WorkspaceContext} context - Executor and verified repository source
 * @param {WorktreeRequest} request - Job and retained checkout
 * @param {string} gitDir - Its expected Git directory
 * @returns {Promise<Pick<AddedWorktree,'baseCommit'|'checkedOutBase'|'branch'>|undefined>}
 * Base evidence kept by this daemon for this checkout */
export async function retainedCheckoutBase(context, request, gitDir) {
  const source = context.sources.get(request.repoDir);
  if (!request.remote || !source) {
    return;
  }
  const saved = await readJson(
    checkoutBaseFile(context.paths, request.job.id),
    null
  );
  if (!saved || saved.source !== source || saved.ref !== request.job.baseRef) {
    return;
  }
  const worktree = await directoryId(request.worktree);
  const registration = await directoryId(gitDir);
  if (
    worktree &&
    registration &&
    worktree === saved.worktree &&
    registration === saved.registration
  ) {
    return saved;
  }
}
