import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { z } from 'zod';

import { conflict } from '#core/errors.mjs';
import { readTextFile } from '#core/fs.mjs';
import { COMMIT_SUBJECT_MAX } from '#services/constants.mjs';
import { assertJobBranch } from '#services/job-branch.mjs';
import { scrubText } from '#services/logs.mjs';

import { DEFAULT_GIT_EMAIL, GIT_TIMEOUTS } from './constants.mjs';
import { publishFinalCommit, UNKNOWN_REPOSITORY } from './publish.mjs';
import { PushSecurityError } from './push.mjs';

/**
 * @import {
 *   FinalizeInput,
 *   FinalizeResult,
 *   GitOptions,
 *   WorkspaceContext,
 * } from './types.d.ts'
 */

/**
 * `-c key=value` arguments for each config pair.
 *
 * @param {[string, string][]} pairs - Config keys and values
 * @returns {string[]} git arguments
 */
const configArgs = pairs =>
  pairs.flatMap(([key, value]) => ['-c', `${key}=${value}`]);

const reserved =
  /^[^\S\n]*(?:co-authored-by|reviewed-by|approved-by|signed-off-by|vespiary-[\w-]*|assisted-by)[^\S\n]*[:=]/im;
const unsafe = /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2028\u2029]/u;

/** @param {string} value - Message or trailer */
const clean = value => !unsafe.test(value.replaceAll(/[\n\t]/g, ''));

/**
 * @param {string|null} raw - File contents
 * @param {string} title - Fallback subject
 * @param {string[]} names - Configured trailers
 */
const messageText = (raw, title, names) => {
  const keys = new Set(names.map(name => name.toLowerCase()));
  /** @param {string} value - Agent input or title */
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
async function recordFix(context, input, options, result) {
  const fix = input.workspace.integratedTree ?? input.job.metadata?.fixCommit;
  if (/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(String(fix))) {
    const files = await context.run(
      ['diff', '--name-only', '-z', '--no-renames', String(fix), 'HEAD', '--'],
      options
    );
    const paths = files.split('\0').filter(Boolean);
    result.testsOnlyFix =
      paths.length > 0 &&
      paths.every(path =>
        /(?:^|\/)(?:tests?|__tests__|__snapshots__|specs?)(?:\/|$)|\.(?:test|spec)\.[^/]+$|\.snap$/.test(
          path
        )
      );
  }
}

/**
 * Commits whatever the agent left uncommitted, as the configured user and
 * signed when signing is on.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {FinalizeInput} input - The workspace, job, git user and signing
 * config
 * @param {GitOptions} options - git options for the worktree
 * @returns {Promise<boolean>} Whether there was anything to commit
 */
const commitLeftovers = async (context, input, options) => {
  const status = await context.run(['status', '--porcelain'], options);
  const merge = await context.probe(
    ['rev-parse', '--verify', 'MERGE_HEAD'],
    options
  );
  if (!status.trim() && !merge) {
    return false;
  }

  await context.run(['add', '-A'], options);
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

  const identity = configArgs([
    ['user.name', input.gitUser.name],
    ['user.email', input.gitUser.email ?? DEFAULT_GIT_EMAIL],
  ]);
  const dir = await mkdtemp(join(tmpdir(), 'vespiary-message-'));
  try {
    const file = join(dir, 'message');
    await writeFile(file, message, { mode: 0o600, flag: 'wx' });
    await context.run(
      [
        ...identity,
        ...configArgs(input.signing ?? []),
        'commit',
        '--quiet',
        '--cleanup=verbatim',
        '-F',
        file,
      ],
      {
        ...options,
        env: { ...options.env, ...input.commitEnv },
        timeoutMs: GIT_TIMEOUTS.commit,
      }
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  return true;
};

/**
 * @param {WorkspaceContext} context - Git runners
 * @param {GitOptions} options - Worktree options
 */
const detachedError = async (context, options) => {
  const status = await context.run(
    ['status', '--porcelain', '--untracked-files=normal'],
    options
  );
  return status.trim()
    ? 'Detached HEAD has uncommitted changes that could not be saved to a branch'
    : null;
};

/**
 * @param {FinalizeInput['workspace']} workspace - Workspace saved at job start
 */
const recordedIdentity = workspace => {
  if (workspace.repositoryIdentity === undefined) {
    throw conflict(UNKNOWN_REPOSITORY);
  }
  return workspace.repositoryIdentity;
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

  const options = { cwd: workspace.root, env: context.worktreeEnv(workspace) };
  try {
    if (!workspace.branch) {
      result.error = await detachedError(context, options);
      return result;
    }
    if (input.branchRules) {
      assertJobBranch(workspace.branch, input.branchRules);
    }
    result.committed = await integrate(context, input, options);
    const head = await context.run(['rev-parse', 'HEAD'], options);
    result.commit = head.trim();
    await recordCommits(context, workspace, options, result);

    await recordFix(context, input, options, result);
    if (input.push && result.commits > 0) {
      const created = await publishWorkspaceCommit(
        context,
        input,
        result.commit,
        options
      );
      result.pushed = true;
      result.createdBranch = created ? workspace.branch : undefined;
    }
  } catch (error) {
    if (error instanceof PushSecurityError) {
      result.securityAlert = true;
    }
    result.error = scrubText(/** @type {Error} */ (error).message);
  }

  return result;
};
/** @param {WorkspaceContext} context - Git context
 * @param {FinalizeInput} input - Work and grant
 * @param {string} commit - Saved object
 * @param {GitOptions} options - Worktree options */
function publishWorkspaceCommit(context, input, commit, options) {
  const { workspace } = input;
  if (!input.project || !input.branchRules) {
    throw conflict('missing project or branch rules for push');
  }
  return publishFinalCommit(
    {
      observe: input.observe,
      project: input.project,
      context,
      branchRules: input.branchRules,
      account: input.account,
      identity: recordedIdentity(workspace),
      id: input.job.autopilot?.root ?? input.job.id,
      recordedBranch: input.job.branch,
      branch: workspace.branch,
      commit,
      options,
      env: context.worktreeEnv(workspace, input.pushEnv),
    },
    input.retryPush === true
  );
}

/** Replay a reviewed linear range or make a two-parent commit, using executor signing.
 * @param {WorkspaceContext} context - Worktree Git access
 * @param {FinalizeInput} input - Commit identity and job
 * @param {GitOptions} options - Worktree options */
async function integrate(context, input, options) {
  const { mergeMethod, mergeHead } = input.job.metadata ?? {};
  if (
    input.job.createdBy !== 'merge-queue' ||
    (!['rebase', 'keep'].includes(String(mergeMethod)) &&
      !(mergeMethod === 'squash' && input.job.metadata.deterministic === true))
  ) {
    return commitLeftovers(context, input, options);
  }
  const head = z
    .string()
    .regex(/^[a-f0-9]{40}$/)
    .parse(mergeHead);
  const status = await context.run(['status', '--porcelain'], options);
  if (status.trim()) {
    throw new Error('Integration requires a clean checkout');
  }
  try {
    const identity = configArgs([
      ['user.name', input.gitUser.name],
      ['user.email', input.gitUser.email ?? DEFAULT_GIT_EMAIL],
      ...(input.signing ?? []),
    ]);
    if (mergeMethod === 'squash') {
      return squash(context, input, options, head);
    }
    const args =
      mergeMethod === 'keep'
        ? ['merge', '--no-ff', '--no-edit', head]
        : ['cherry-pick', `HEAD..${head}`];
    await context.run([...identity, ...args], {
      ...options,
      env: { ...options.env, ...input.commitEnv },
      timeoutMs: GIT_TIMEOUTS.commit,
    });
    return true;
  } catch (error) {
    const unmerged = await context.run(['ls-files', '--unmerged'], options);
    if (unmerged.trim()) {
      throw new Error('Reviewed changes conflict with target', {
        cause: error,
      });
    }
    throw error;
  }
}

/** @param {WorkspaceContext} context - Git runners
 * @param {GitOptions} options - Checkout
 * @param {boolean} committed - Executor made a commit */
async function subjectBody(context, options, committed) {
  if (committed) {
    const body = await context.run(['log', '-1', '--format=%B'], options);
    return body.split('\n\nVespiary-Job:')[0].trim();
  }
}

/** @param {WorkspaceContext} context - Worktree Git access
 * @param {GitOptions} options - Worktree options
 * @param {string} base - Starting commit */
async function countAhead(context, options, base) {
  const ahead = await context.run(
    ['rev-list', '--count', `${base}..HEAD`],
    options
  );
  return Number(ahead.trim()) || 0;
}

/** Merge from the original boundary even if the target reverted a prefix.
 * @param {WorkspaceContext} context - Worktree Git access
 * @param {FinalizeInput} input - Commit identity and job
 * @param {GitOptions} options - Worktree options
 * @param {string} head - Reviewed commit */
async function squash(context, input, options, head) {
  const sha = z.string().regex(/^[a-f0-9]{40}$/);
  const base = sha.parse(input.job.metadata.reviewedBase);
  await context.run(['merge-base', '--is-ancestor', base, head], options);
  const merged = await context.run(
    ['merge-tree', '--write-tree', `--merge-base=${base}`, 'HEAD', head],
    options
  );
  const tree = sha.parse(merged.trim());
  await context.run(['read-tree', '-m', '-u', 'HEAD', tree], options);
  const committed = await commitLeftovers(context, input, options);
  const actual = await context.run(['rev-parse', 'HEAD^{tree}'], options);
  if (actual.trim() !== tree) {
    throw new Error('Integration differs from reviewed merge');
  }
  return committed;
}

/**
 * Record the commits created in this attempt.
 * @param {WorkspaceContext} context - Git runners
 * @param {import('./types.d.ts').Workspace} workspace - The job checkout
 * @param {GitOptions} options - Checkout options
 * @param {import('./workspace-types.d.ts').FinalizeResult} result - Branch outcome
 */
async function recordCommits(context, workspace, options, result) {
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
}

/**
 * Read a bounded excerpt for issue detection without affecting branch delivery.
 * @param {WorkspaceContext} context - Git runners
 * @param {GitOptions} options - Checkout options
 * @param {string} base - Starting commit
 */
async function readMessages(context, options, base) {
  try {
    const messages = await context.run(
      ['log', '-100', '--format=%B', `${base}..HEAD`],
      options
    );
    return messages.slice(0, 64_000);
  } catch {
    return '';
  }
}
