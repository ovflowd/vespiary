import { conflict } from '#core/errors.mjs';

import { openConflicts } from './conflict-hunks.mjs';
import { putBack } from './cut-merge.mjs';
import { isIntegration } from './integration-job.mjs';
import { comparisonTree, mergeLists } from './merge-lists.mjs';
import {
  addWork,
  mergeInstructions,
  identity,
  keepLinear,
  loadMerge,
  MERGE_FILE,
  mergeTree,
  objectId,
  protectIgnored,
  readMerge,
  stageWork,
  UnresolvedMerge,
} from './merge-work.mjs';
import { currentTarget, integrateReview } from './review-base.mjs';
import { hasChanges } from './stage-files.mjs';
import { assertMerged, assertRebased, isRebasing } from './unsettled.mjs';
import { worktreeOptions } from './workspace-context.mjs';
import { writeWorktreeFile } from './worktree-files.mjs';

export { hasChanges } from './stage-files.mjs';

/** @import { ReviewRepository } from './review-history.mjs' */
/** @import {ExecJob,FinalizeInput,GitOptions, Workspace, WorkspaceContext} from './types.d.ts' */
/** @import {Job} from '#services/types.d.ts' */
/** @import {MergeState} from './merge-work.mjs' */
/** @typedef {Job & Pick<ExecJob,'checkedLater'|'rebaseQueue'>} CheckedJob */

/** Return the current target when the worktree has yet to integrate it.
 * @param {WorkspaceContext} context - Trusted Git runner
 * @param {Workspace} workspace - Prepared worktree
 * @param {Job} job - Job whose base is tracked
 * @returns {Promise<string | null>}
 * Null when the target is already present or cannot be resolved.
 */
const missingFromHead = async (context, workspace, job) => {
  const base = await currentTarget(context, workspace, job);
  if (!base) {
    return null;
  }
  const options = worktreeOptions(context, workspace);
  const head = await context.probe(
    ['merge-base', '--is-ancestor', base, 'HEAD'],
    options
  );
  if (head !== null) {
    return null;
  }
  // An unfinished rebase detaches HEAD. Until it ends, the branch has the work.
  const rebasing = await isRebasing(workspace.gitDir);
  if (!rebasing || !workspace.branch) {
    return base;
  }
  const branch = await context.probe(
    ['merge-base', '--is-ancestor', base, `refs/heads/${workspace.branch}`],
    options
  );
  return branch === null ? base : null;
};

/** Accept a pending merge only once the checked files are fully staged.
 * @param {WorkspaceContext} context - Trusted Git runner
 * @param {Workspace} workspace - Completed worktree
 * @param {Job} job - Job whose base is tracked
 * @returns {Promise<string | null>}
 * The base to integrate, or null when no integration is needed.
 */
export async function behindBase(context, workspace, job) {
  const base = await missingFromHead(context, workspace, job);
  if (base && job.mode === 'rw') {
    const options = worktreeOptions(context, workspace);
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

/** The agent's own commits can land while it works. Measured from there, the
 * job would seem to have changed nothing.
 * @param {WorkspaceContext} context - Trusted Git runner
 * @param {GitOptions} options - Completed worktree
 * @param {string} tested - Newest commit the work shares with its target
 * @param {string} work - Snapshot of the work
 * @returns {Promise<boolean>} Whether the target has all of it */
const alreadyThere = async (context, options, tested, work) => {
  const head = await context.run(['rev-parse', 'HEAD'], options);
  const same = await context.probe(
    ['diff', '--quiet', tested, work, '--'],
    options
  );
  return head.trim() === tested && same !== null;
};

/** How finished work relates to a target it does not contain. The branch and
 * the files stay as they are.
 * @param {WorkspaceContext} context - Trusted Git runner
 * @param {Workspace} workspace - Completed worktree
 * @param {CheckedJob} job - Finished job
 * @param {string} target - Newest target commit
 * @returns {Promise<{tested:string|null,conflicts:string[],kept?:boolean}>} The target commit it was checked on, and the files somebody has to resolve */
export async function compareTarget(context, workspace, job, target) {
  await assertRebased(workspace.gitDir, true);
  const options = worktreeOptions(context, workspace);
  const pending = await context.probe(
    ['rev-parse', '--verify', 'MERGE_HEAD'],
    options
  );
  const work = await retainWork(context, options, workspace.gitDir, {
    jobId: job.id,
    pending: pending?.trim(),
  });
  const conflicts = await openConflicts(
    (args, input) => context.run(args, { ...options, input }),
    target,
    work
  );
  const range = { target, work };
  const shared = await keepLinear(context, options, job, range);
  if (shared) {
    return { tested: shared, conflicts, kept: true };
  }
  const { baseCommit } = workspace;
  const base = await context.run(['merge-base', target, work], options);
  const tested = base.trim();
  // An agent can merge a newer target by itself, and a rewritten target can
  // drop the commit the job started from.
  const newer = await context.probe(
    ['merge-base', '--is-ancestor', String(baseCommit), tested],
    options
  );
  const landed = await alreadyThere(context, options, tested, work);
  const kept = newer === null || landed;
  return {
    tested: kept ? baseCommit : tested,
    conflicts,
    ...(kept && { kept: true }),
  };
}

/** Prepare the newest base without rewriting any existing commits.
 * @param {WorkspaceContext} context - Trusted Git runner
 * @param {Workspace} workspace - Prepared worktree
 * @param {CheckedJob} job - Job about to launch
 * @param {{auth?: Record<string,string>,target?:string,history?:ReviewRepository}} [remote] - Transport, an already fetched publication target and a review's own repository
 * @returns {Promise<Workspace>}
 * The workspace with the new base and any unresolved merge recorded.
 */
export async function integrateBase(context, workspace, job, remote = {}) {
  const { auth, target: refreshed, history } = remote;
  if (job.kind === 'review') {
    return integrateReview(context, workspace, job, { auth, history });
  }
  let base = refreshed ?? null;
  if (!base) {
    base = await missingFromHead(context, workspace, job);
  }
  if (!base) {
    return workspace;
  }
  await assertRebased(workspace.gitDir, true);
  await loadMerge(context, workspace, [base, 'HEAD'], auth);
  const options = worktreeOptions(context, workspace);
  const shared = await keepLinear(context, options, job, {
    target: base,
  });
  if (shared) {
    return { ...workspace, baseCommit: shared };
  }
  const { conflicts, target } = await prepareMerge(context, options, {
    jobId: job.id,
    base,
    gitDir: workspace.gitDir,
  });
  // Measure the repair against the original fix target with upstream changes,
  // never against a snapshot that already includes the agent's edits.
  let integratedTree;
  const fix = String(job.metadata?.fixCommit);
  if (objectId.test(fix)) {
    await loadMerge(context, workspace, [fix, target], auth);
    integratedTree = await comparisonTree(context, options, fix, target);
  }
  return {
    ...workspace,
    baseCommit: target,
    pendingMerge: conflicts ? target : undefined,
    integratedTree,
    baseUpdate: mergeInstructions(
      target,
      conflicts,
      Boolean(job.checkedLater && job.metadata?.baseRequeues)
    ),
  };
}

/**
 * Resume a pending merge, or integrate the newer target before checks.
 * @param {WorkspaceContext} context - Git runner
 * @param {GitOptions} options - Job worktree
 * @param {{jobId:string,base:string,gitDir:string|null}} input - Merge parents and private Git directory
 * @returns {Promise<{ target: string; conflicts: boolean; }>}
 * The base actually used, which may be the earlier pending merge parent.
 */
const prepareMerge = async (context, options, { base, gitDir, jobId }) => {
  if (!gitDir) {
    throw conflict('Missing worktree Git directory');
  }
  const pending = await context.probe(
    ['rev-parse', '--verify', 'MERGE_HEAD'],
    options
  );
  const saved = await readMerge(gitDir);
  let previous = pending?.trim();
  let clean = false;
  if (saved && !saved.complete) {
    await installMerge(context, options, gitDir, {
      merged: saved,
      resume: { jobId },
    });
    previous = saved.base;
    // A clean merge that was cut off leaves nothing to resolve.
    clean = !saved.entries.length;
  }

  if (previous === base) {
    return { target: base, conflicts: !clean };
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
  await writeWorktreeFile(gitDir, MERGE_FILE, JSON.stringify(state));
  await installMerge(context, options, gitDir, { merged: state });
  const conflicts = await mergeLists(context, options, state);
  if (!conflicts && merged.entries.length) {
    await stageWork(context, options, gitDir, { jobId, pending: base });
  }
  return { target: base, conflicts };
};

/** Saves what is on disk before a merge that was cut off is put back.
 * @param {WorkspaceContext} context - Git runner
 * @param {GitOptions} options - Job worktree
 * @param {string} gitDir - Private Git directory
 * @param {{jobId:string,merged:MergeState,index?:string}} cut - The plan, and
 * the tree of the index */
const undoCutOff = async (context, options, gitDir, cut) => {
  const { jobId, merged, index } = cut;
  const { ours, tree } = merged;
  const own = await context.run(['rev-parse', `${ours}^{tree}`], options);
  // Work that was staged since is not what read-tree left.
  if (own.trim() !== index) {
    return;
  }
  // Putting files back takes an ignored file in the way for one that can go,
  // and the saved commit has none. Before anything is staged, so that the next
  // try finds the checkout as this one did.
  await protectIgnored(context, options, ours, gitDir);
  const saved = await retainWork(context, options, gitDir, { jobId });
  await putBack(context, options, { jobId, ours, tree, saved });
};

/** Resume at the last atomic index transition. Never check out a tree again
 * over an on-disk resolution after its conflict stages have been restored.
 * @param {WorkspaceContext} context - Git runner
 * @param {GitOptions} options - Job worktree
 * @param {string} gitDir - Private Git directory
 * @param {{merged:MergeState,resume?:{jobId:string}}} plan - Durable checkout
 * plan, and whose it is if it was cut off */
const installMerge = async (context, options, gitDir, { merged, resume }) => {
  const { base } = merged;
  let index;
  if (resume) {
    const unmerged = await context.run(['ls-files', '-u'], options);
    if (!unmerged) {
      index = await context.run(['write-tree'], options);
    }
  }
  if (!merged.checkedOut) {
    if (index?.trim() !== merged.tree) {
      if (resume) {
        const cut = { ...resume, merged, index: index?.trim() };
        await undoCutOff(context, options, gitDir, cut);
      }
      await protectIgnored(context, options, merged.tree, gitDir);
      await context.run(
        ['read-tree', '-m', '-u', merged.ours, merged.tree],
        options
      );
    }
    await writeWorktreeFile(
      gitDir,
      MERGE_FILE,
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
    // The job can write a ref of its choice into the file.
    const note = ['update-ref', '--no-deref', 'AUTO_MERGE', merged.tree];
    await context.run(note, options);
  }
  await writeWorktreeFile(gitDir, 'MERGE_HEAD', `${base}\n`, {
    mode: 0o644,
  });
  await writeWorktreeFile(
    gitDir,
    MERGE_FILE,
    JSON.stringify({ ...merged, checkedOut: true, complete: true })
  );
};

/** Keep a private recovery point before changing any files. Including the
 * previous merge parent prevents replaying changes already resolved on disk.
 * @param {WorkspaceContext} context - Git runner
 * @param {GitOptions} options - Retained worktree
 * @param {string|null} gitDir - Private Git directory
 * @param {{jobId:string,pending?:string}} merge - Scratch owner and previous parent
 * @returns {Promise<string>}
 * A snapshot that can restore the work if integration fails.
 */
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
    [
      'update-ref',
      '--no-deref',
      `refs/worktree/vespiary/${snapshot}`,
      snapshot,
    ],
    options
  );
  return snapshot;
}

/** Stage disk resolutions before checking freshness. An unfinished rebase that
 * recreates a merge has a MERGE_HEAD too, and its index stays as it is.
 * @param {WorkspaceContext} context - Git runner
 * @param {Workspace} workspace - Completed workspace
 * @param {string} jobId - Scratch owner */
export async function stageResolution(context, workspace, jobId) {
  const options = worktreeOptions(context, workspace);
  const pending = await context.probe(
    ['rev-parse', '--verify', 'MERGE_HEAD'],
    options
  );
  const rebasing = await isRebasing(workspace.gitDir);
  if (!pending || rebasing) {
    return;
  }
  await stageWork(context, options, workspace.gitDir, {
    jobId,
    pending: pending.trim(),
  });
}

/** @param {WorkspaceContext} context - Git runner
 * @param {FinalizeInput} input - Completed job
 * @param {GitOptions} options - Checkout
 * @returns {Promise<boolean>}
 * False when pending changes cannot be staged safely.
 */
export async function stageLeftovers(context, input, options) {
  await assertRebased(input.workspace.gitDir);
  const changed = await hasChanges(context, options);
  const merge = await context.probe(
    ['rev-parse', '--verify', 'MERGE_HEAD'],
    options
  );
  if (!changed && !merge) {
    return false;
  }

  if (merge && !isIntegration(input.job)) {
    await stageWork(context, options, input.workspace.gitDir, {
      jobId: input.job.id,
      pending: merge.trim(),
    });
  } else {
    await assertMerged(context, options);
    await addWork(context, options, input.workspace.gitDir);
    const clean = await context.probe(['diff', '--cached', '--quiet'], options);
    if (!merge && clean !== null) {
      return false;
    }
  }
  return true;
}
