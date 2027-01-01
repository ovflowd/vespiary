import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { writeFileAtomic } from '#core/atomic-write.mjs';
import { pathExists } from '#core/file-entry.mjs';

import { gitPaths } from './check-command.mjs';
import { closing, confirmationFile } from './merge-work.mjs';

/** @import { Context } from './check-command.mjs' */

/** The daemon's rule for what may be staged: every conflict is one of text,
 * which its markers show, or the agent confirmed the others.
 * @param {Context} ctx - Launch
 * @param {string[]} paths - Unmerged paths
 * @param {string} merge - Incoming parent
 * @returns {Promise<boolean>} Whether all of them may be staged */
const resolvable = async (ctx, paths, merge) => {
  const file = join(ctx.run.files.scratch, confirmationFile(merge));
  const confirmed = await pathExists(file);
  if (confirmed) {
    return true;
  }
  for (const path of paths) {
    const marked = await gitPaths(ctx, [
      'grep',
      '-q',
      '-I',
      '-E',
      closing(merge),
      'AUTO_MERGE',
      '--',
      `:(literal)${path}`,
    ]);
    if (!marked) {
      return false;
    }
  }
  return true;
};

/** @param {Context} ctx - Launch
 * @returns {Promise<{index:string,paths:string[]}|undefined>} What a pending
 * merge has left to stage, if it may be */
const resolutions = async ctx => {
  if (!ctx.run.spec.gate || !ctx.run.spec.workspaceRoot) {
    return;
  }
  const head = await gitPaths(ctx, [
    'rev-parse',
    '--verify',
    '--quiet',
    'MERGE_HEAD',
  ]);
  if (!head) {
    return;
  }
  const paths = await gitPaths(ctx, [
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--name-only',
    '--diff-filter=U',
    '-z',
  ]);
  if (!paths?.length) {
    return;
  }
  const ready = await resolvable(ctx, paths, head[0].trim());
  const index = await gitPaths(ctx, [
    'rev-parse',
    '--path-format=absolute',
    '--git-path',
    'index',
  ]);
  if (ready && index) {
    return { index: index[0].replace(/\n$/, ''), paths };
  }
};

/**
 * Runs checks as if the resolved conflicts of a pending merge were staged.
 * Nobody has staged them yet, since an agent whose sandbox keeps Git metadata
 * read-only cannot, and tools such as lint-staged fail on an unmerged index.
 * The index gets its bytes back, so the daemon alone decides what is committed.
 *
 * @template T
 * @param {Context} ctx - Launch
 * @param {() => Promise<T>} check - Runs the checks
 * @returns {Promise<T>} What they found
 */
export async function withResolutionsStaged(ctx, check) {
  const found = await resolutions(ctx);
  if (!found) {
    return check();
  }
  const { index, paths } = found;
  const bytes = await readFile(index);
  const { mode } = await stat(index);
  try {
    // Not `git add`, which would run Git in each submodule.
    await gitPaths(ctx, [
      'update-index',
      '--add',
      '--remove',
      '--replace',
      '--',
      ...paths,
    ]);
    return await check();
  } finally {
    await writeFileAtomic(index, bytes, { mode: mode & 0o777 });
  }
}
