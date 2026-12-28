/** @import { Published } from './publish.mjs' */

import { z } from 'zod';

import { conflict } from '#core/errors.mjs';
import { readTextFile } from '#core/fs.mjs';
import { COMMIT_SUBJECT_MAX } from '#services/constants.mjs';
import { assertJobBranch } from '#services/job-branch.mjs';
import { scrubText } from '#services/logs/redaction.mjs';
import { testPath } from '#src/review/convergence.mjs';

import { hasChanges, stageLeftovers } from './base-freshness.mjs';
import { GIT_TIMEOUTS } from './constants.mjs';
import { errorKind } from './failure-kind.mjs';
import { position, writeFinalCommits } from './final-commits.mjs';
import { integrationBase } from './integration-job.mjs';
import { named } from './landing-rule.mjs';
import { UnresolvedMerge } from './merge-work.mjs';
import { publishRound, UNKNOWN_REPOSITORY } from './publish.mjs';
import { PushSecurityError } from './push.mjs';
import { applyApproved, repairCommit, replay, squash } from './replay.mjs';
import { assertStillLockedDown } from './repo-guard.mjs';
import { committerSettings, SAME_CANDIDATE } from './same-commit.mjs';
import { retain, unanswered } from './unpushed.mjs';

/**
 * @import {
 *   Workspace,
 *   FinalizeInput,
 *   FinalizeResult,
 *   GitOptions,
 *   WorkspaceContext,
 * } from './types.d.ts'
 */

/**
 * @param {FinalizeInput} input - Commit identity and signing configuration
 * @returns {string[]}
 * Git arguments for identity and signing, including merge-candidate settings.
 */
const identityArgs = input =>
  [
    ...committerSettings(input.gitUser),
    ...(input.job.createdBy === 'merge-queue' ? SAME_CANDIDATE : []),
    ...(input.signing ?? []),
  ].flatMap(([key, value]) => ['-c', `${key}=${value}`]);

const reserved =
  /^[^\S\n]*(?:co-authored-by|reviewed-by|approved-by|signed-off-by|vespiary-[\w-]*|assisted-by)[^\S\n]*[:=]/im;
const unsafe = /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2028\u2029]/u;

/**
 * @param {string} value - Message or trailer
 * @returns {boolean}
 * False for unsafe controls other than permitted line and tab separators.
 */
const clean = value => !unsafe.test(value.replaceAll(/[\n\t]/g, ''));

/**
 * @param {string|null} raw - File contents
 * @param {string} title - Fallback subject
 * @param {string[]} names - Configured trailers
 * @returns {string}
 * The fallback when the supplied subject or body fails validation.
 */
const messageText = (raw, title, names) => {
  const keys = new Set(names.map(name => name.toLowerCase()));
  /**
   * @param {string} value - Agent input or title
   * @returns {boolean}
   * False when the text contains a reserved marker or managed trailer.
   */
  const safeText = value =>
    clean(value) &&
    !reserved.test(value) &&
    !value
      .split('\n')
      .some(line => keys.has(line.split(/[:=]/, 1)[0].trim().toLowerCase()));
  const subject = raw?.split('\n', 1)[0].trim() ?? '';
  const fallback =
    safeText(title) && title.trim() ? title.trim() : 'Job changes';
  return raw &&
    subject &&
    [...subject].length <= COMMIT_SUBJECT_MAX &&
    safeText(raw)
    ? raw.trim()
    : fallback;
};

/**
 * Reads bounded agent input without following links and appends trusted trailers.
 * @param {Pick<FinalizeInput,'messagePath'|'model'|'trailers'> & {job:Pick<FinalizeInput['job'],'title'|'id'|'provider'>}} input - Commit context
 * @returns {Promise<string>} The message
 */
export const commitMessage = async input => {
  const { job, messagePath } = input;
  let raw = null;
  if (messagePath) {
    raw = await readTextFile(messagePath, { maxBytes: 65537 }).catch(
      () => null
    );
  }
  const trailers = z
    .record(z.string().regex(/^[\w-]+$/), z.string().max(512))
    .safeParse(input.trailers);
  const lines = [
    messageText(raw, job.title, Object.keys(trailers.data ?? {})),
    '',
    `Vespiary-Job: ${job.id}`,
  ];
  for (const [key, value] of Object.entries(trailers.data ?? {})) {
    if (
      /^(?:co-authored-by$|reviewed-by$|approved-by$|signed-off-by$|vespiary-)/i.test(
        key
      )
    ) {
      throw new Error('Reserved commit trailer');
    }
    const expanded = value
      .replaceAll('{provider}', () => job.provider)
      .replaceAll('{model}', () => input.model ?? 'default');
    if (expanded.includes('\n')) {
      throw new Error('Invalid multiline trailer');
    }
    lines.push(`${key}: ${expanded}`);
  }
  const message = lines.join('\n');
  if (
    !clean(message) ||
    job.id.includes('\n') ||
    Buffer.byteLength(message) > 65536
  ) {
    throw new Error('Invalid or oversized commit message');
  }
  return message;
};

/** Summarize the committed changes without collecting patch text.
 * @param {WorkspaceContext} context - Git runner
 * @param {GitOptions} options - Worktree options
 * @param {string} base - Recorded starting point
 * @returns {Promise<string | undefined>}
 * Undefined when the commit has no diffstat.
 */
const diffStat = async (context, options, base) => {
  const stat = await context
    .run(
      [
        'diff',
        '--no-ext-diff',
        '--no-textconv',
        '--shortstat',
        base,
        'HEAD',
        '--',
      ],
      options
    )
    .catch(() => '');
  return stat.trim() || undefined;
};

/** @param {WorkspaceContext} context - Git context
 * @param {FinalizeInput} input - Job and checkout
 * @param {GitOptions} options - Worktree options
 * @param {FinalizeResult} result - Completion evidence */
const recordFix = async (context, input, options, result) => {
  const fix = input.workspace.integratedTree ?? input.job.metadata?.fixCommit;
  if (/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(String(fix))) {
    const diff = ['diff', '--name-only', '-z', '--no-renames'];
    const range = [String(fix), 'HEAD', '--'];
    const files = await context.run([...diff, ...range], options);
    const paths = files.split('\0').filter(Boolean);
    result.testsOnlyFix = paths.length > 0 && paths.every(testPath);
    const removed = await context.run(
      [...diff, '--diff-filter=DT', ...range],
      options
    );
    result.testsKept = result.testsOnlyFix && !removed;
  }
};

/**
 * Commits whatever the agent left uncommitted, as the configured user and
 * signed when signing is on.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {FinalizeInput} input - The workspace, job, git user and signing
 * config
 * @param {GitOptions} options - git options for the worktree
 * @param {string[]} [author] - Reviewed author and date for a squash
 * @returns {Promise<boolean>} Whether there was anything to commit
 */
const commitLeftovers = async (context, input, options, author = []) => {
  const staged = await stageLeftovers(context, input, options);
  if (!staged) {
    return false;
  }
  const message = await commitMessage(
    input.job.createdBy === 'merge-queue' &&
      typeof input.job.metadata.mergeMessage === 'string'
      ? {
          ...input,
          messagePath: undefined,
          job: { ...input.job, title: input.job.metadata.mergeMessage },
        }
      : input
  );

  const args = [...identityArgs(input), 'commit', '--quiet', ...author];
  await context.run([...args, '--cleanup=verbatim', '-F', '-'], {
    ...options,
    env: { ...options.env, ...input.commitEnv },
    input: message,
    timeoutMs: GIT_TIMEOUTS.commit,
  });
  return true;
};

/**
 * @param {WorkspaceContext} context - Git runners
 * @param {GitOptions} options - Worktree options
 * @returns {Promise<'Detached HEAD has uncommitted changes that could not be saved to a branch' | null>}
 * A job-facing message only when unsaved changes remain detached.
 */
const detachedError = async (context, options) => {
  const unsaved = await hasChanges(context, options, [
    '--untracked-files=normal',
  ]);
  return unsaved
    ? 'Detached HEAD has uncommitted changes that could not be saved to a branch'
    : null;
};

/**
 * Commits what the agent left uncommitted and pushes the branch when asked. A
 * git failure is reported in the result, not thrown: the job's own result still
 * gets recorded.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {FinalizeInput} input - The workspace, job, git user, signing config
 * and push settings
 * @returns {Promise<FinalizeResult>} The head commit, commits ahead of the
 * base, and what was done
 */
export const finalizeWorkspace = async (context, input) => {
  const { workspace } = input;
  /** @type {FinalizeResult} */
  const result = {
    commit: null,
    commits: 0,
    committed: false,
    pushed: false,
    error: null,
  };
  if (!workspace.isGit) {
    return result;
  }

  try {
    await assertStillLockedDown(context, workspace);
  } catch (error) {
    const { message } = /** @type {Error} */ (error);
    const kept = `The job's changes are not committed and stay in ${workspace.root}. Fix this, then retry the job.`;
    result.error = workspace.branch ? `${message}. ${kept}` : message;
    result.failureKind = errorKind(error) ?? 'refused';

    return result;
  }

  const { root: cwd, branch } = workspace;
  const options = { cwd, branch, env: context.worktreeEnv(workspace) };
  try {
    if (!workspace.branch) {
      result.error = await detachedError(context, options);
      return result;
    }
    if (input.branchRules) {
      assertJobBranch(workspace.branch, input.branchRules);
    }
    if (input.pendingPush) {
      Object.assign(result, input.pendingPush);
    } else {
      await saveIntegration(context, input, options, result);
      await recordFix(context, input, options, result);
    }
    const { commit, commits } = result;
    if (input.push && commit && commits > 0) {
      const published = await publishCommit(context, input, commit, options);
      Object.assign(result, published, { pushed: true });
    }
  } catch (error) {
    if (error instanceof PushSecurityError) {
      result.securityAlert = true;
    }
    result.error = scrubText(/** @type {Error} */ (error).message, 1000);
    result.failureKind = errorKind(error);
    result.unanswered = unanswered(error);
    result.retryable = error instanceof UnresolvedMerge;
  }
  await retain(context, input, options, result);

  return result;
};

/** @param {WorkspaceContext} context - Git context
 * @param {FinalizeInput} input - Work and grant
 * @param {string} commit - Saved object
 * @param {GitOptions} options - Worktree options
 * @returns {Promise<Published>}
 * The final publication result, including any transport failure.
 */
const publishCommit = (context, input, commit, options) => {
  const { workspace } = input;
  if (!input.project || !input.branchRules) {
    throw conflict('missing project or branch rules for push');
  }
  if (workspace.repositoryIdentity === undefined) {
    throw conflict(UNKNOWN_REPOSITORY);
  }
  return publishRound(
    {
      names: input.names,
      owner: input.owner,
      observe: input.observe,
      project: input.project,
      context,
      branchRules: input.branchRules,
      account: input.account,
      identity: workspace.repositoryIdentity,
      id: input.job.autopilot?.root ?? input.job.id,
      recordedBranch: input.job.branch,
      start: input.job.metadata?.fixCommit,
      branch: workspace.branch,
      commit,
      options,
      env: context.worktreeEnv(workspace, input.pushEnv),
    },
    input.job.id,
    { retry: input.retryPush }
  );
};

/** Replay a reviewed linear range or make a two-parent commit, using executor signing.
 * @param {WorkspaceContext} context - Worktree Git access
 * @param {FinalizeInput} input - Commit identity and job
 * @param {GitOptions} options - Worktree options
 * @returns {Promise<boolean>}
 * The resulting commit details or a recoverable integration failure.
 */
const integrate = async (context, input, options) => {
  const { mergeMethod } = input.job.metadata ?? {};
  if (
    input.job.createdBy !== 'merge-queue' ||
    (!['rebase', 'keep'].includes(String(mergeMethod)) &&
      !(mergeMethod === 'squash' && input.job.metadata.deterministic === true))
  ) {
    return commitLeftovers(context, input, options);
  }
  const unsaved = await hasChanges(context, options);
  const start = await context.run(['rev-parse', 'HEAD'], options);
  if (unsaved || start.trim() !== input.workspace.baseCommit) {
    throw new Error('Integration requires a clean checkout');
  }
  try {
    if (mergeMethod === 'squash') {
      const committed = await squash(context, input, options, commitLeftovers);
      return committed;
    }
    const merged = await applyApproved(context, input, options);
    return merged;
  } catch (error) {
    const unmerged = await context.run(
      ['diff', '--name-only', '--diff-filter=U', '-z'],
      options
    );
    const files = unmerged.split('\0').filter(Boolean);
    if (files.length) {
      throw new Error(
        `Reviewed changes conflict with target in ${named(files)}`,
        { cause: error }
      );
    }
    throw error;
  }
};

/** @param {WorkspaceContext} context - Git runners
 * @param {GitOptions} options - Checkout
 * @param {boolean} committed - Executor made a commit
 * @returns {Promise<string | undefined>}
 * The message before Vespiary's job trailers.
 */
const subjectBody = async (context, options, committed) => {
  if (committed) {
    const body = await context.run(
      ['log', '--no-show-signature', '-1', '--format=%B'],
      options
    );
    return body.split('\n\nVespiary-Job:')[0].trim();
  }
};

/** @param {WorkspaceContext} context - Worktree Git access
 * @param {GitOptions} options - Worktree options
 * @param {string} base - Starting commit
 * @returns {Promise<number>}
 * The number of commits beyond the base, defaulting to zero for empty output.
 */
const countAhead = async (context, options, base) => {
  const ahead = await context.run(
    ['rev-list', '--count', `${base}..HEAD`],
    options
  );
  return Number(ahead.trim()) || 0;
};

/**
 * Record the commits created in this attempt.
 * @param {WorkspaceContext} context - Git runners
 * @param {Workspace} workspace - The job checkout
 * @param {GitOptions} options - Checkout options
 * @param {FinalizeResult} result - Branch outcome
 */
const recordCommits = async (context, workspace, options, result) => {
  result.subjectBody = await subjectBody(context, options, result.committed);
  if (workspace.baseCommit) {
    result.commits = await countAhead(context, options, workspace.baseCommit);
    result.diffStat = await diffStat(context, options, workspace.baseCommit);
    if (result.commits > 0) {
      const messages = await readMessages(
        context,
        options,
        workspace.baseCommit
      );
      result.issueText = messages;
    }
  }
};

/**
 * Read a bounded excerpt for issue detection without affecting branch delivery.
 * @param {WorkspaceContext} context - Git runners
 * @param {GitOptions} options - Checkout options
 * @param {string} base - Starting commit
 * @returns {Promise<string>} An empty excerpt when the log cannot be read.
 */
const readMessages = async (context, options, base) => {
  try {
    const messages = await context.run(
      ['log', '--no-show-signature', '-100', '--format=%B', `${base}..HEAD`],
      options
    );
    return messages.slice(0, 64_000);
  } catch {
    return '';
  }
};

/** @param {WorkspaceContext} context - Git runner
 * @param {FinalizeInput} input - Job
 * @param {GitOptions} options - Checkout
 * @param {FinalizeResult} result - Evidence */
const saveIntegration = async (context, input, options, result) => {
  const { workspace } = input;
  const before = await position(context, options);
  if (
    input.job.createdBy === 'merge-queue' &&
    input.job.metadata?.replayChange === true
  ) {
    result.replay = await replay(context, input, options);
  } else {
    result.committed = await integrate(context, input, options);
    if (
      input.job.createdBy === 'merge-queue' &&
      input.job.metadata?.repairFrom
    ) {
      await repairCommit(context, input, options);
      result.committed = true;
    }
  }
  result.commit = await writeFinalCommits(context, input, options, before);
  const baseCommit = integrationBase(input.job) ?? workspace.baseCommit;
  if (result.replay) {
    result.committed = result.commit !== baseCommit;
  }
  await recordCommits(context, { ...workspace, baseCommit }, options, result);
};
