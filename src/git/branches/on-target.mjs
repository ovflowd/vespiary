import { GitFailure } from '#executor/git-said.mjs';
import { git, MergeConflictError } from '#executor/git.mjs';

/** @import {GitOptions} from '#executor/types.d.ts' */

/** Work that a person landed in a commit of their own has no record. It counts
 * only if merging the branch would change nothing, whichever of its commits the
 * target may already know. A single start could hide what a later commit removes.
 * @param {GitOptions} options - Recovery repository
 * @param {string} tip - Target
 * @param {string} sha - Branch
 * @returns {Promise<string|null|undefined>} Why nothing would be lost, or null
 * when Git could not compare */
export async function onTarget(options, tip, sha) {
  const missing = await git(
    ['rev-list', '--boundary', '--reverse', sha, `^${tip}`, '--'],
    options
  );
  const commits = missing.split('\n').filter(Boolean);
  if (!commits.length) {
    return 'landed';
  }
  const fork = commits.find(commit => commit.startsWith('-'))?.slice(1);
  if (!fork) {
    // The histories share no commit.
    return;
  }
  const trees = await git(
    ['rev-parse', ...[fork, sha, tip].map(commit => `${commit}^{tree}`)],
    options
  );
  const [before, after, target] = trees.trim().split('\n');
  if (before === after) {
    return;
  }
  for (const start of commits.map(commit => commit.replace(/^-/, ''))) {
    try {
      const merged = await git(
        ['merge-tree', '--write-tree', `--merge-base=${start}`, tip, sha],
        options
      );
      if (merged.trim() !== target) {
        return;
      }
    } catch (error) {
      // A conflict is an answer. Any other failure of Git is none: null.
      const answered = error instanceof MergeConflictError;
      if (answered || error instanceof GitFailure) {
        return answered ? undefined : null;
      }
      throw error;
    }
  }
  return 'already on the target';
}
