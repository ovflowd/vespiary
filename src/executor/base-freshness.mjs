import { join } from 'node:path';

import { conflict } from '#core/errors.mjs';
import { readJson, writeFileAtomic } from '#core/fs.mjs';

import { resolveBase } from './branches.mjs';
import { PermanentJobError } from './errors.mjs';
import { MergeConflictError } from './git.mjs';
import { isIntegration } from './integration-job.mjs';
import {
  addWork,
  confirmationFile,
  protectIgnored,
  stageWork,
  UnresolvedMerge,
} from './merge-work.mjs';
import { reviewPaths } from './worktree.mjs';

/** @import {FinalizeInput,GitOptions, Workspace, WorkspaceContext} from './types.d.ts' */
/** @import {Job} from '#services/types.d.ts' */

export const staleBase = 'blocked: stale base';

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
async function missingFromHead(context, workspace, job) {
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
  return head === null ? base : null;
}

/** Accept a pending merge only once the checked files are fully staged.
 * @param {WorkspaceContext} context - Trusted Git runner
 * @param {Workspace} workspace - Completed worktree
 * @param {Job} job - Job whose base is tracked */
export async function behindBase(context, workspace, job) {
  const base = await missingFromHead(context, workspace, job);
  if (base && job.mode === 'rw') {
    const options = {
      cwd: workspace.root,
      env: context.worktreeEnv(workspace),
    };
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
  const base = await missingFromHead(context, workspace, job);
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
  const { conflicts, target } = await prepareMerge(context, options, {
    pending,
    jobId: job.id,
    base,
    gitDir: workspace.gitDir,
  });
  // Measure the repair against the original fix target with upstream changes,
  // never against a snapshot that already includes the agent's edits.
  let integrated;
  const fix = String(job.metadata?.fixCommit);
  if (/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(fix)) {
    integrated = await mergeTree(context, options, fix, target);
  }
  return {
    ...workspace,
    baseCommit: target,
    pendingMerge: conflicts ? target : undefined,
    integratedTree: integrated?.tree,
    baseUpdate: instructions(target, conflicts),
  };
}

/**
 * Resume a pending merge, or integrate the newer target before checks.
 * @param {WorkspaceContext} context - Git runner
 * @param {GitOptions} options - Job worktree
 * @param {{jobId:string,pending:string|null,base:string,gitDir:string|null}} input - Merge parents and private Git directory
 */
async function prepareMerge(
  context,
  options,
  { pending, base, gitDir, jobId }
) {
  if (!gitDir) {
    throw conflict('Missing worktree Git directory');
  }
  const file = join(gitDir, 'vespiary-merge.json');
  /** @type {MergeState|null} */
  const saved = await readJson(file, null);
  let previous = pending?.trim();
  if (saved && !saved.complete) {
    await installMerge(context, options, gitDir, {
      merged: saved,
      resume: true,
    });
    previous = saved.base;
  }

  if (previous === base) {
    return { target: base, conflicts: true };
  }
  const status = await context.run(['status', '--porcelain'], options);
  let ours = 'HEAD';
  if (previous || status.trim()) {
    try {
      ours = await retainWork(context, options, gitDir, {
        jobId,
        pending: previous,
      });
    } catch (error) {
      if (previous && error instanceof UnresolvedMerge) {
        return { target: previous, conflicts: true };
      }
      throw error;
    }
  }
  const merged = await mergeTree(context, options, ours, base);
  const state = { ...merged, ours, base, checkedOut: false, complete: false };
  await writeFileAtomic(file, JSON.stringify(state));
  await installMerge(context, options, gitDir, {
    merged: state,
    resume: false,
  });
  return { target: base, conflicts: merged.entries.length > 0 };
}

/** @typedef {{tree:string,entries:string[],ours:string,base:string,checkedOut:boolean,complete:boolean}} MergeState */

/** Resume at the last atomic index transition. Never check out a tree again
 * over an on-disk resolution after its conflict stages have been restored.
 * @param {WorkspaceContext} context - Git runner
 * @param {GitOptions} options - Job worktree
 * @param {string} gitDir - Private Git directory
 * @param {{merged:MergeState,resume:boolean}} plan - Durable checkout plan */
async function installMerge(context, options, gitDir, { merged, resume }) {
  const { base } = merged;
  const file = join(gitDir, 'vespiary-merge.json');
  let index;
  if (resume) {
    const unmerged = await context.run(['ls-files', '-u'], options);
    if (!unmerged) {
      index = await context.run(['write-tree'], options);
    }
  }
  if (!merged.checkedOut) {
    if (index?.trim() !== merged.tree) {
      await protectIgnored(context, options, merged.tree, gitDir);
      await context.run(
        ['read-tree', '-m', '-u', merged.ours, merged.tree],
        options
      );
    }
    await writeFileAtomic(
      file,
      JSON.stringify({ ...merged, checkedOut: true })
    );
  }
  // An unmerged index or a staged resolution means update-index already ran.
  if (
    merged.entries.length &&
    (!merged.checkedOut || index?.trim() === merged.tree)
  ) {
    // Replace the merged stage-zero records with Git's original conflict stages.
    const paths = new Set(
      merged.entries.map(entry => entry.slice(entry.indexOf('\t') + 1))
    );
    const remove = [...paths].map(
      path => `0 ${'0'.repeat(base.length)}\t${path}`
    );
    await context.run(['update-index', '-z', '--index-info'], {
      ...options,
      input: [...remove, ...merged.entries, ''].join('\0'),
    });
  }
  if (merged.entries.length) {
    await context.run(['update-ref', 'AUTO_MERGE', merged.tree], options);
  }
  await writeFileAtomic(join(gitDir, 'MERGE_HEAD'), `${base}\n`, {
    mode: 0o644,
  });
  await writeFileAtomic(
    file,
    JSON.stringify({ ...merged, checkedOut: true, complete: true })
  );
}

const identity = [
  '-c',
  'user.name=Vespiary',
  '-c',
  'user.email=vespiary@localhost',
];

/** @param {string} base - Current target
 * @param {boolean} conflicts - Whether resolution is needed */
function instructions(base, conflicts) {
  const next = conflicts
    ? `Resolve conflicts on disk and remove all conflict markers. After resolving ALL binary and structural conflicts (including deletions), confirm the on-disk result with touch "$TMPDIR/${confirmationFile(base)}".`
    : 'Preserve the merged changes.';
  return `The executor merged base ${base}. ${next} Rerun checks on this tree. The executor stages and commits the result.`;
}

/** Compute a merge without moving the branch or touching the index.
 * @param {WorkspaceContext} context - Git runner
 * @param {GitOptions} options - Job worktree
 * @param {string} ours - Job snapshot
 * @param {string} base - Updated target */
async function mergeTree(context, options, ours, base) {
  try {
    const tree = await context.run(
      ['merge-tree', '--write-tree', '-z', '--no-messages', ours, base],
      options
    );
    return { tree: tree.split('\0')[0].trim(), entries: [] };
  } catch (error) {
    if (!(error instanceof MergeConflictError)) {
      throw error;
    }
    return { tree: error.tree, entries: error.entries };
  }
}

/** Keep a private recovery point before changing any files. Including the
 * previous merge parent prevents replaying changes already resolved on disk.
 * @param {WorkspaceContext} context - Git runner
 * @param {GitOptions} options - Retained worktree
 * @param {string|null} gitDir - Private Git directory
 * @param {{jobId:string,pending?:string}} merge - Scratch owner and previous parent */
export async function retainWork(context, options, gitDir, merge) {
  const { pending } = merge;
  await stageWork(context, options, gitDir, merge);
  const tree = await context.run(['write-tree'], options);
  const parents = pending ? ['-p', pending] : [];
  const saved = await context.run(
    [
      ...identity,
      'commit-tree',
      tree.trim(),
      '-p',
      'HEAD',
      ...parents,
      '-m',
      'Retained job work',
    ],
    options
  );
  const snapshot = saved.trim();
  await context.run(
    ['update-ref', `refs/worktree/vespiary/${snapshot}`, snapshot],
    options
  );
  return snapshot;
}

/** Stage disk resolutions before checking freshness.
 * @param {WorkspaceContext} context - Git runner
 * @param {Workspace} workspace - Completed workspace
 * @param {string} jobId - Scratch owner */
export async function stageResolution(context, workspace, jobId) {
  const options = { cwd: workspace.root, env: context.worktreeEnv(workspace) };
  const pending = await context.probe(
    ['rev-parse', '--verify', 'MERGE_HEAD'],
    options
  );
  if (!pending) {
    return;
  }
  await stageWork(context, options, workspace.gitDir, {
    jobId,
    pending: pending.trim(),
  });
}

/** @param {WorkspaceContext} context - Git runner
 * @param {FinalizeInput} input - Completed job
 * @param {GitOptions} options - Checkout */
export async function stageLeftovers(context, input, options) {
  const status = await context.run(['status', '--porcelain'], options);
  const merge = await context.probe(
    ['rev-parse', '--verify', 'MERGE_HEAD'],
    options
  );
  if (!status.trim() && !merge) {
    return false;
  }

  if (merge && !isIntegration(input.job)) {
    await stageWork(context, options, input.workspace.gitDir, {
      jobId: input.job.id,
      pending: merge.trim(),
    });
  } else {
    await addWork(context, options, input.workspace.gitDir);
    const clean = await context.probe(['diff', '--cached', '--quiet'], options);
    if (!merge && clean !== null) {
      return false;
    }
  }
  return true;
}
