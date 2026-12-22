import { resolveBase } from './branches.mjs';
import { PermanentJobError } from './errors.mjs';
import { MergeConflictError } from './git.mjs';
import { reviewPaths } from './worktree.mjs';

/** @import {Workspace, WorkspaceContext} from './types.d.ts' */
/** @import {Job} from '#services/types.d.ts' */

export const staleBase = 'blocked: stale base';

/** @param {Job} job - Candidate for merge queue integration */
export function isIntegration(job) {
  return job.createdBy === 'merge-queue' && Boolean(job.metadata?.mergeHead);
}

/** Legacy reviews with no recoverable source have no known target.
 * @param {Job} job - Pinned review or writable work */
function targetRef(job) {
  if (job.kind !== 'review') {
    return job.baseRef;
  }
  const target = job.metadata?.reviewBaseRef;
  return typeof target === 'string' || target === null ? target : undefined;
}

/** Return the current target when the worktree has yet to integrate it.
 * @param {WorkspaceContext} context - Trusted Git runner
 * @param {Workspace} workspace - Prepared worktree
 * @param {Job} job - Job whose base is tracked */
export async function behindBase(context, workspace, job) {
  if (
    !workspace.repoDir ||
    !workspace.isGit ||
    isIntegration(job) ||
    !(job.mode === 'rw' || typeof job.metadata?.reviewCommit === 'string')
  ) {
    return null;
  }
  const baseRef = targetRef(job);
  if (baseRef === undefined) {
    return null;
  }
  const base = await resolveBase(context, workspace.repoDir, {
    baseRef,
    remote: workspace.remote,
  });
  const options = { cwd: workspace.root, env: context.worktreeEnv(workspace) };
  const head = await context.probe(
    ['merge-base', '--is-ancestor', base, 'HEAD'],
    options
  );
  if (head !== null) {
    return null;
  }
  if (job.mode === 'rw') {
    const pending = await context.probe(
      ['rev-parse', '--verify', 'MERGE_HEAD'],
      options
    );
    if (pending?.trim() === base) {
      const conflicts = await context.run(['ls-files', '--unmerged'], options);
      if (!conflicts.trim()) {
        return null;
      }
    }
  }
  return base;
}

/** Check mergeability without changing the commit named by the verdict.
 * @param {WorkspaceContext} context - Trusted Git runner
 * @param {Workspace} workspace - Detached review
 * @param {Job} job - Pinned review
 * @param {string} base - Current target */
async function prepareReview(context, workspace, job, base) {
  const options = { cwd: workspace.root, env: context.worktreeEnv(workspace) };
  try {
    await context.run(['merge-tree', '--write-tree', base, 'HEAD'], options);
  } catch (error) {
    if (!(error instanceof MergeConflictError)) {
      throw error;
    }
    throw new PermanentJobError(
      `${staleBase} (${base}). Resolve merge conflicts with the target on the author's branch and request a review of the new commit.`,
      { cause: error }
    );
  }
  // Preserve the narrower verification delta for follow-up reviews.
  if (job.metadata.reviewBase) {
    return workspace;
  }
  const ancestor = await context.run(['merge-base', base, 'HEAD'], options);
  const boundary = ancestor.trim();
  const reviewFiles = await reviewPaths(boundary, 'HEAD', args =>
    context.run(args, options)
  );
  return {
    ...workspace,
    reviewFiles,
    baseUpdate: `Review the pinned commit against merge base ${boundary}.`,
  };
}

/** Prepare the newest base without rewriting any existing commits.
 * @param {WorkspaceContext} context - Trusted Git runner
 * @param {Workspace} workspace - Prepared worktree
 * @param {Job} job - Job about to launch */
export async function integrateBase(context, workspace, job) {
  const base = await behindBase(context, workspace, job);
  if (!base) {
    return workspace;
  }
  if (job.kind === 'review') {
    return prepareReview(context, workspace, job, base);
  }
  const options = { cwd: workspace.root, env: context.worktreeEnv(workspace) };
  const pending = await context.probe(
    ['rev-parse', '--verify', 'MERGE_HEAD'],
    options
  );
  let merged = null;
  if (!pending) {
    merged = await context.probe(
      [
        '-c',
        'user.name=Vespiary',
        '-c',
        'user.email=vespiary@localhost',
        '-c',
        'rerere.enabled=false',
        'merge',
        '--no-edit',
        '--no-commit',
        '--no-ff',
        base,
      ],
      options
    );
  }
  let integratedTree;
  if (job.metadata?.fixCommit) {
    // The ort strategy records its pre-resolution tree even for conflicts.
    let tree;
    if (merged === null) {
      tree = await context.probe(
        ['rev-parse', '--verify', 'AUTO_MERGE^{tree}'],
        options
      );
    } else {
      tree = await context.run(['write-tree'], options);
    }
    integratedTree = tree?.trim();
  }
  return {
    ...workspace,
    integratedTree,
    baseUpdate:
      merged === null
        ? `Integrate current base ${base} and resolve any conflicts before finishing.`
        : `The executor started a merge of current base ${base}. Preserve the merge when finishing.`,
  };
}
