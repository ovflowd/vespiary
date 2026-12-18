import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { z } from 'zod';

import { readTextFile } from '#core/fs.mjs';
import { assertJobBranch } from '#services/job-branch.mjs';

import { DEFAULT_GIT_EMAIL, GIT_TIMEOUTS } from './constants.mjs';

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
  /^[^\S\n]*(?:approved-by|signed-off-by|vespiary-[\w-]*|assisted-by)[^\S\n]*[:=]/im;
const unsafe = /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u;

/** @param {string} value - Message or trailer */
const clean = value => !unsafe.test(value.replaceAll(/[\n\t]/g, ''));

/** @param {string} value - Agent input or title */
const safeText = value => clean(value) && !reserved.test(value);

/**
 * @param {string|null} raw - File contents
 * @param {string} title - Fallback subject
 */
const messageText = (raw, title) => {
  const subject = raw?.split('\n', 1)[0].trim() ?? '';
  const fallback =
    safeText(title) && title.trim() ? title.trim() : 'Job changes';
  return raw && subject && [...subject].length <= 100 && safeText(raw)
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
  const lines = [messageText(raw, job.title), '', `Vespiary-Job: ${job.id}`];
  const trailers = z
    .record(z.string().regex(/^[\w-]+$/), z.string().max(512))
    .safeParse(input.trailers);
  for (const [key, value] of Object.entries(trailers.data ?? {})) {
    if (/^(?:approved-by$|signed-off-by$|vespiary-)/i.test(key)) {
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
  if (!status.trim()) {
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
 * Pushes the job's branch to origin.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {FinalizeInput} input - The workspace and the environment pushes run
 * with
 * @param {GitOptions} options - git options for the worktree
 * @param {string} commit - Exact job commit to push
 * @returns {Promise<string | null>} Why the push was skipped, or null once it
 * went through
 */
const pushBranch = async (context, input, options, commit) => {
  const branch = input.workspace.branch ?? '';
  assertJobBranch(branch, input.branchRules);
  const pushOptions = {
    cwd: options.cwd,
    env: context.worktreeEnv(input.workspace, input.pushEnv),
    timeoutMs: GIT_TIMEOUTS.push,
  };
  const remote = await context.probe(
    ['remote', 'get-url', '--push', '--all', 'origin'],
    pushOptions
  );
  if (!remote?.trim() || remote.trim().includes('\n')) {
    return 'push skipped: expected one origin push URL';
  }
  const destination = `refs/heads/${branch}`;
  const refs = await context.run(
    ['ls-remote', '--symref', '--', remote.trim(), destination, 'HEAD'],
    pushOptions
  );
  const head = /^ref: refs\/heads\/(.+)\tHEAD$/m.exec(refs);
  if (!head) {
    return 'push skipped: unknown remote default branch';
  }
  assertJobBranch(branch, [...(input.branchRules ?? []), head[1]]);
  let expected = '';
  for (const line of refs.split('\n')) {
    const [value, name] = line.split('\t');
    if (name !== destination) {
      continue;
    }
    if (value.startsWith('ref: ')) {
      return 'push skipped: symbolic remote branch';
    }
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value) || expected) {
      return 'push skipped: ambiguous remote branch';
    }
    expected = value;
  }
  // An explicit lease alone would allow overwriting divergent history.
  if (expected) {
    await context.run(
      ['merge-base', '--is-ancestor', expected, commit],
      options
    );
  }
  await context.run(
    [
      'push',
      '--quiet',
      '--no-follow-tags',
      `--force-with-lease=${destination}:${expected}`,
      'origin',
      `${commit}:${destination}`,
    ],
    pushOptions
  );

  return null;
};

/** Replay a reviewed linear range or make a two-parent commit, using executor signing.
 * @param {WorkspaceContext} context - Worktree Git access
 * @param {FinalizeInput} input - Commit identity and job
 * @param {GitOptions} options - Worktree options */
async function integrate(context, input, options) {
  const { mergeMethod, mergeHead } = input.job.metadata ?? {};
  if (
    input.job.createdBy !== 'merge-queue' ||
    !['rebase', 'keep'].includes(String(mergeMethod))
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
  const args =
    mergeMethod === 'keep'
      ? ['merge', '--no-ff', '--no-edit', head]
      : ['cherry-pick', `HEAD..${head}`];
  await context.run(
    [
      ...configArgs([
        ['user.name', input.gitUser.name],
        ['user.email', input.gitUser.email ?? DEFAULT_GIT_EMAIL],
        ...(input.signing ?? []),
      ]),
      ...args,
    ],
    {
      ...options,
      env: { ...options.env, ...input.commitEnv },
      timeoutMs: GIT_TIMEOUTS.commit,
    }
  );
  return true;
}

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
  if (!workspace.isGit || !workspace.branch) {
    return result;
  }

  const options = { cwd: workspace.root, env: context.worktreeEnv(workspace) };
  try {
    if (input.branchRules) {
      assertJobBranch(workspace.branch, input.branchRules);
    }
    result.committed = await integrate(context, input, options);
    const head = await context.run(['rev-parse', 'HEAD'], options);
    result.commit = head.trim();
    if (result.committed) {
      const body = await context.run(['log', '-1', '--format=%B'], options);
      result.subjectBody = body.split('\n\nVespiary-Job:')[0].trim();
    }

    if (workspace.baseCommit) {
      const ahead = await context.run(
        ['rev-list', '--count', `${workspace.baseCommit}..HEAD`],
        options
      );
      result.commits = Number(ahead.trim()) || 0;
    }

    if (input.push && result.commits > 0) {
      result.error = await pushBranch(context, input, options, result.commit);
      result.pushed = result.error === null;
    }
  } catch (error) {
    result.error = /** @type {Error} */ (error).message;
  }

  return result;
};
