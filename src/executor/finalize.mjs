import { z } from 'zod';

import { readTextFile } from '#core/fs.mjs';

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
  const parsed = z
    .string()
    .refine(
      value =>
        Buffer.byteLength(value) <= 65536 &&
        !value.includes('\0') &&
        [...value.split(/\r?\n/, 1)[0].trim()].length > 0 &&
        [...value.split(/\r?\n/, 1)[0].trim()].length <= 100
    )
    .safeParse(raw);
  const lines = [
    parsed.success ? parsed.data.trim() : job.title,
    '',
    `Vespiary-Job: ${job.id}`,
  ];
  const trailers = z
    .record(z.string().regex(/^[\w-]+$/), z.string().max(512))
    .safeParse(input.trailers);
  for (const [key, value] of Object.entries(trailers.data ?? {})) {
    if (key.toLowerCase() !== 'vespiary-job') {
      const expanded = value
        .replaceAll('{provider}', () => job.provider)
        .replaceAll('{model}', () => input.model ?? 'default');
      lines.push(`${key}: ${expanded.replaceAll(/[\r\n\0]/g, ' ')}`);
    }
  }
  return lines.join('\n');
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
  const message = await commitMessage(input);
  const identity = configArgs([
    ['user.name', input.gitUser.name],
    ['user.email', input.gitUser.email ?? DEFAULT_GIT_EMAIL],
  ]);
  await context.run(
    [
      ...identity,
      ...configArgs(input.signing ?? []),
      'commit',
      '--quiet',
      '-m',
      message,
    ],
    {
      ...options,
      env: { ...options.env, ...input.commitEnv },
      timeoutMs: GIT_TIMEOUTS.commit,
    }
  );

  return true;
};

/**
 * Pushes the job's branch to origin.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {FinalizeInput} input - The workspace and the environment pushes run
 * with
 * @param {GitOptions} options - git options for the worktree
 * @returns {Promise<string | null>} Why the push was skipped, or null once it
 * went through
 */
const pushBranch = async (context, input, options) => {
  const remote = await context.probe(['remote', 'get-url', 'origin'], options);
  if (remote === null) {
    return 'push skipped: the repository has no origin remote';
  }

  await context.run(
    [
      'push',
      '--quiet',
      '--set-upstream',
      'origin',
      `HEAD:refs/heads/${input.workspace.branch}`,
    ],
    {
      cwd: options.cwd,
      env: context.worktreeEnv(input.workspace, input.pushEnv),
      timeoutMs: GIT_TIMEOUTS.push,
    }
  );

  return null;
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
  if (!workspace.isGit || !workspace.branch) {
    return result;
  }

  const options = { cwd: workspace.root, env: context.worktreeEnv(workspace) };
  try {
    result.committed = await commitLeftovers(context, input, options);
    const head = await context.run(['rev-parse', 'HEAD'], options);
    result.commit = head.trim();

    if (workspace.baseCommit) {
      const ahead = await context.run(
        ['rev-list', '--count', `${workspace.baseCommit}..HEAD`],
        options
      );
      result.commits = Number(ahead.trim()) || 0;
    }

    if (input.push && result.commits > 0) {
      result.error = await pushBranch(context, input, options);
      result.pushed = result.error === null;
    }
  } catch (error) {
    result.error = /** @type {Error} */ (error).message;
  }

  return result;
};
