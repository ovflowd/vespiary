import { conflict } from '#core/errors.mjs';
import { scrubText } from '#services/logs.mjs';

import { DEFAULT_GIT_EMAIL, GIT_TIMEOUTS } from './constants.mjs';
import { publish, repositoryIdentity } from './publish.mjs';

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
 * A job the previous release started, then picked up again after an upgrade,
 * never recorded its origin: record it now, as that release pushed to
 * whatever origin was. An origin found unsafe at the start is recorded as
 * null and still refused.
 *
 * @param {FinalizeInput['workspace']} workspace - The job's workspace
 * @param {NonNullable<FinalizeInput['project']>} project - The job's project
 * @param {GitOptions} options - git options for the worktree
 * @returns {Promise<void>}
 */
const recordLegacyIdentity = async (workspace, project, options) => {
  if (workspace.repositoryIdentity === undefined) {
    workspace.repositoryIdentity = await repositoryIdentity(project, options);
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
      const status = await context.run(
        ['status', '--porcelain', '--untracked-files=normal'],
        options
      );
      if (status.trim()) {
        result.error =
          'Detached HEAD has uncommitted changes that could not be saved to a branch';
      }
      return result;
    }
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
      if (!input.project) {
        throw conflict('missing project for push');
      }
      await recordLegacyIdentity(workspace, input.project, options);
      await publish({
        project: input.project,
        account: input.account,
        identity: workspace.repositoryIdentity,
        id: input.job.id,
        recordedBranch: input.job.branch,
        branch: workspace.branch,
        commit: result.commit,
        options,
        env: context.worktreeEnv(workspace, input.pushEnv),
      });
      result.pushed = true;
    }
  } catch (error) {
    result.error = scrubText(/** @type {Error} */ (error).message);
  }

  return result;
};
