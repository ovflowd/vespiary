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
      `${input.job.title}\n\nVespiary-Job: ${input.job.id}`,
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
