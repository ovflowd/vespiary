import { join } from 'node:path';

import { pathExists } from '#core/file-entry.mjs';

import { named } from './landing-rule.mjs';
import { UnresolvedMerge } from './merge-work.mjs';

/** @import {GitOptions, WorkspaceContext} from './types.d.ts' */

/** What a Git folder holds while a rebase has commits left to replay. `git am`
 * uses `rebase-apply` too, without a branch to return to. */
const REBASE_STATE = ['rebase-merge', 'rebase-apply/head-name'];

/** A commit now would miss what the rebase has yet to replay, and would leave
 * the branch where it was.
 * @param {string|null} gitDir - Private Git directory
 * @param {boolean} [updatingTarget] - Whether a newer target needs integration
 * @returns {Promise<void>}
 * @throws {UnresolvedMerge} While a rebase is under way */
export async function assertRebased(gitDir, updatingTarget = false) {
  if (!gitDir) {
    return;
  }
  for (const state of REBASE_STATE) {
    const underWay = await pathExists(join(gitDir, state));
    if (underWay) {
      throw new UnresolvedMerge(
        updatingTarget
          ? 'The target moved and a rebase is unfinished. Retry only after the rebase is complete. Otherwise, save any edits you need and start a new job. Uncommitted work stays in this checkout.'
          : 'A rebase is unfinished, so nothing is committed. Finish it with git rebase --continue, or undo it with git rebase --abort'
      );
    }
  }
}

/** A conflicted cherry-pick, revert or stash leaves no MERGE_HEAD, and
 * `git add -A` would take its markers for the work.
 * @param {WorkspaceContext} context - Git runner
 * @param {GitOptions} options - Checkout
 * @returns {Promise<void>}
 * @throws {UnresolvedMerge} While Git lists a file as unmerged */
export async function assertMerged(context, options) {
  const unmerged = await context.run(
    ['diff', '--name-only', '--diff-filter=U', '-z'],
    options
  );
  if (unmerged) {
    const files = named(unmerged.split('\0').filter(Boolean));
    throw new UnresolvedMerge(
      `Git lists files in conflict, so nothing is committed: ${files}. Resolve them and stage each with git add or git rm`
    );
  }
}
