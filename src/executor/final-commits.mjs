import { hasErrorCode } from '#core/errors.mjs';
import { seal } from '#git/seal.mjs';
import { leavesDrafts } from '#services/job-model.mjs';

import { resolveCommit } from './branches.mjs';
import { assistedRewrite } from './commit-message.mjs';
import { DEFAULT_GIT_EMAIL, GIT_TIMEOUTS } from './constants.mjs';
import { isIntegration } from './integration-job.mjs';
import { objectId } from './merge-work.mjs';
import { refMover } from './own-branch.mjs';
import { keepTrying } from './settle.mjs';
import { writeWorktreeFile } from './worktree-files.mjs';

/**
 * @import {
 *   ExecutorRuntime,
 *   FinalizeInput,
 *   FinalNote,
 *   GitOptions,
 *   SealPlan,
 *   TrackedJob,
 *   Workspace,
 *   WorkspaceContext,
 * } from './types.d.ts'
 */
/** @import { Job } from '#services/types.d.ts' */
/**
 * Where a checkout is, with a merge that is pending and what Git made of its
 * conflicts.
 * @typedef {{ head: string, merge?: string, conflicts?: string }} Position
 */

/**
 * Notes up to which commit a job's branch is final. The store keeps it, since
 * agents can write into the clone and a retry starts with a new state file. A
 * daemon that stops meanwhile leaves the job to its next start.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime, on a node with the
 * store
 * @param {TrackedJob} item - The job
 * @param {FinalNote} note - The newest final commit
 * @returns {Promise<void>}
 */
export const recordFinal = async (runtime, item, note) => {
  const { queue } = runtime.ctx.services;
  await keepTrying(
    runtime,
    item,
    () => queue.recordFinalCommit(item.id, item.token, note),
    { what: 'note the final commits' }
  );
  const { metadata } = item.state.job;
  metadata.finalCommits = { ...metadata.finalCommits, ...note };
};

/**
 * Where the drafts start that a job goes on with, when it continues one that
 * has no final commit.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {Job} job - The job
 * @returns {Promise<FinalNote | undefined>} What the job that made them noted,
 * or none when there are no such drafts or that job is gone
 */
const draftsStart = async ({ ctx }, { metadata: { fixOf, fixCommit } }) => {
  if (!fixOf || fixCommit) {
    return undefined;
  }
  try {
    const source = await ctx.services.jobs.get(String(fixOf));
    const { commit, others } = source.metadata.finalCommits ?? {};
    return commit && { commit, others };
  } catch (error) {
    if (hasErrorCode(error, 'E_NOT_FOUND')) {
      return undefined;
    }
    throw error;
  }
};

/**
 * Notes where the job's branch starts, before its agent can change it. What it
 * had by then is not the job's, such as the commits of a person's own branch. A
 * retry keeps the first note: its branch holds the earlier drafts.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {Workspace} workspace - Its checkout
 * @returns {Promise<void>}
 */
export const recordStart = async (runtime, item, workspace) => {
  const { job } = item.state;
  if (
    !leavesDrafts(job) ||
    !workspace.branch ||
    job.metadata.finalCommits.commit
  ) {
    return;
  }
  const drafts = await draftsStart(runtime, job);
  const start = await runtime.workspaces.start(workspace);
  await recordFinal(runtime, item, drafts ?? start);
};

/**
 * What the Git host said its branches point to, of those commits the clone
 * has. The clone's own `refs/remotes/origin/` is no witness: every job of the
 * project can write there, and could name drafts so that they stay as they
 * are. Without an answer of the host nothing is named.
 *
 * @param {WorkspaceContext} context - Git runner, which keeps the answer
 * @param {string | null | undefined} repoDir - The shared clone
 * @param {GitOptions} options - The job's checkout
 * @returns {Promise<string[]>} Commits
 */
const hostTips = async (context, repoDir, options) => {
  const said = new Set(context.tips.get(repoDir ?? '')?.values());
  const ids = [...said].filter(commit => objectId.test(commit));
  if (!ids.length) {
    return [];
  }
  const found = await context.run(
    ['cat-file', '--batch-check=%(objectname) %(objecttype)'],
    { ...options, input: Buffer.from(ids.join('\n')) }
  );
  return found
    .split('\n')
    .map(line => line.split(' '))
    .filter(([, type]) => type === 'commit')
    .map(([commit]) => commit);
};

/**
 * What the branches of the Git host point to. In a folder, which has no host
 * to ask, what its repository names them, and also the target, which can be
 * newer than the job's start.
 *
 * @param {WorkspaceContext} context - Git runner
 * @param {FinalizeInput} input - The finished job
 * @param {GitOptions} options - Its checkout
 * @returns {Promise<string[]>} Commits
 */
const branchTips = async (context, { workspace, job }, options) => {
  if (workspace.remote) {
    const said = await hostTips(context, workspace.repoDir, options);
    return said;
  }
  const refs = await context.run(
    [
      'for-each-ref',
      '--format=%(objectname) %(objecttype) %(symref)',
      'refs/remotes/origin/',
    ],
    options
  );
  const tips = refs
    .split('\n')
    .map(line => line.split(' '))
    .filter(([, type, symbolic]) => type === 'commit' && !symbolic)
    .map(([commit]) => commit);
  if (!workspace.repoDir) {
    return tips;
  }
  const name = job.baseRef ? `refs/heads/${job.baseRef}` : 'HEAD';
  const target = await resolveCommit(context, workspace.repoDir, name);
  return target ? [...tips, target] : tips;
};

/**
 * @param {WorkspaceContext} context - Git runner
 * @param {GitOptions} options - Checkout
 * @returns {Promise<string>} The commit it is at
 */
const headOf = async (context, options) => {
  const head = await context.run(['rev-parse', 'HEAD'], options);
  return head.trim();
};

/**
 * @param {WorkspaceContext} context - Git runner
 * @param {Workspace} workspace - Checkout before its agent starts
 * @returns {Promise<FinalNote>} Its commit, and in a folder those of the
 * branches that have more. In a clone, the local ones belong to other jobs
 */
export const startOf = async (context, workspace) => {
  const options = { cwd: workspace.root, env: context.worktreeEnv(workspace) };
  const commit = await headOf(context, options);
  if (workspace.remote) {
    return { commit };
  }
  const tips = await context.run(
    [
      'for-each-ref',
      '--no-merged=HEAD',
      '--format=%(objectname)',
      'refs/heads/',
    ],
    options
  );
  const others = new Set(tips.split('\n').filter(Boolean));
  return { commit, others: [...others] };
};

/**
 * @param {WorkspaceContext} context - Git runner
 * @param {GitOptions} options - Checkout
 * @param {boolean} sealed - Whether final commits replace the drafts. Only then
 * can a pending merge have to come back
 * @returns {Promise<Position>} Where it is
 */
export const position = async (context, options, sealed) => {
  const head = await headOf(context, options);
  if (!sealed) {
    return { head };
  }
  const merge = await context.probe(
    ['rev-parse', '--verify', 'MERGE_HEAD'],
    options
  );
  const conflicts = await context.probe(
    ['rev-parse', '--verify', 'AUTO_MERGE'],
    options
  );
  return { head, merge: merge?.trim(), conflicts: conflicts?.trim() };
};

/**
 * Replaces the drafts of a finished job by its final commits, and notes the
 * newest before anything is pushed. Without them, a commit made for leftover
 * work is taken back, so an unsigned one never looks like the result. The
 * drafts of a job without a plan are its final commits.
 *
 * @param {WorkspaceContext} context - Git runner
 * @param {FinalizeInput} input - The finished job
 * @param {GitOptions} options - Its checkout, with everything committed
 * @param {Position} before - Where the agent left it
 * @returns {Promise<string>} The newest commit of the job. Other jobs can move
 * its branch in a shared clone, so nobody may read it from there again
 */
export const writeFinalCommits = async (context, input, options, before) => {
  const { seal: plan } = input;
  const head = await headOf(context, options);
  if (!plan) {
    return head;
  }
  // Before the signing, which takes a while.
  const move = await refMover(
    args => context.run(args, options),
    input.workspace,
    context.isolated
  );
  let at = head;
  /** @param {string} to - What the checkout gets */
  const advance = async to => {
    await move(to, at);
    at = to;
  };
  try {
    const final = await replaceDrafts(context, input, options, {
      plan,
      head,
      advance,
    });
    return final;
  } catch (error) {
    const { gitDir } = input.workspace;
    await advance(before.head);
    if (before.merge && gitDir) {
      await writeWorktreeFile(gitDir, 'MERGE_HEAD', `${before.merge}\n`, {
        mode: 0o644,
      });
      if (before.conflicts) {
        // The check for conflict markers compares with it on the next try.
        const note = ['update-ref', '--no-deref', 'AUTO_MERGE'];
        await context.run([...note, before.conflicts], options);
      }
    }
    throw error;
  }
};

/**
 * @param {WorkspaceContext} context - Git runner
 * @param {FinalizeInput} input - The finished job
 * @param {GitOptions} options - Its checkout
 * @param {{ plan: SealPlan, head: string, advance: (to: string) => Promise<void> }} drafts
 * - How to write them, the newest of them, and what moves the checkout from it
 * @returns {Promise<string>} The newest commit of the job
 */
const replaceDrafts = async (context, input, options, drafts) => {
  const { workspace, job, gitUser } = input;
  const { plan, head, advance } = drafts;
  const { sign, fetched, check, record } = plan;
  const env = {
    ...options.env,
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_NO_LAZY_FETCH: '1',
  };
  const { mergeHead, finalCommits } = job.metadata;
  const known = [
    workspace.baseCommit,
    finalCommits?.commit,
    ...(finalCommits?.others ?? []),
    isIntegration(job) ? mergeHead : null,
  ];
  const named = await branchTips(context, input, options);
  const written = await seal(
    (args, data) =>
      context.run(args, {
        ...options,
        env,
        input: data,
        encoding: 'latin1',
        timeoutMs: GIT_TIMEOUTS.commit,
      }),
    {
      head,
      known: known.filter(commit => objectId.test(String(commit))),
      named,
      trusted: workspace.remote && fetched,
      committer: { ...gitUser, email: gitUser.email ?? DEFAULT_GIT_EMAIL },
      sign,
      check,
      reword: assistedRewrite(input),
    }
  );
  const final = written.get(head);
  if (!final) {
    return head;
  }
  await advance(final);
  // An agent can leave the branch on one of its own commits and go on without.
  const branch = `refs/heads/${workspace.branch}`;
  const tip = await context.probe(['rev-parse', '--verify', branch], options);
  const moved = written.get(String(tip?.trim()));
  if (moved) {
    const from = String(tip?.trim());
    await context.run(
      ['update-ref', '--no-deref', branch, moved, from],
      options
    );
  }
  await record(final);
  return final;
};
