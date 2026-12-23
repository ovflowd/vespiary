import { HARDENED_GIT } from './constants.mjs';
import { git, gitTry } from './git.mjs';

/**
 * @import {
 *   GitOptions,
 *   WorkspaceContext,
 *   WorkspaceManagerDeps,
 *   WorktreeRef,
 * } from './types.d.ts'
 */

/**
 * What the workspace modules share: the git environment, and git runners that
 * stay safe where agents can write. Isolated, an agent can add files to the git
 * dir of a repository the daemon runs git in (it is group-writable, if sticky),
 * and a `commondir` there would point the daemon's git at a repository the
 * agent controls: commands in the repository's own directory run with the git
 * dir pinned (`gitDirs`).
 *
 * @param {WorkspaceManagerDeps} deps - Paths, git environment, logger and
 * whether agents run as another user
 * @returns {WorkspaceContext} The context
 */
export const createWorkspaceContext = ({
  paths,
  env,
  log,
  isolated = false,
}) => {
  const prefix = isolated ? HARDENED_GIT : [];
  /** @type {Map<string, string>} */
  const gitDirs = new Map();
  /** @type {Map<string, string>} */
  const sources = new Map();

  return {
    paths,
    env,
    log,
    isolated,
    gitDirs,
    sources,

    /**
     * Runs git, failing on a non-zero exit.
     *
     * @param {string[]} args - git's arguments
     * @param {GitOptions} options - Working directory, environment and timeout
     * @returns {Promise<string>} git's stdout
     */
    run: (args, options) => git([...prefix, ...args], options),

    /**
     * Runs git as a probe.
     *
     * @param {string[]} args - git's arguments
     * @param {GitOptions} options - Working directory, environment and timeout
     * @returns {Promise<string | null>} git's stdout, or null when it failed
     */
    probe: (args, options) => gitTry([...prefix, ...args], options),

    /**
     * Options for git commands in a repository's own directory, with its git
     * dir pinned when isolated.
     *
     * @param {string} repoDir - The repository
     * @param {number} [timeoutMs] - Longer than git's default timeout
     * @returns {GitOptions} The options
     */
    at(repoDir, timeoutMs) {
      const gitDir = gitDirs.get(repoDir);
      const pinned =
        isolated && gitDir
          ? { ...env, GIT_DIR: gitDir, GIT_COMMON_DIR: gitDir }
          : env;

      return { cwd: repoDir, env: pinned, ...(timeoutMs ? { timeoutMs } : {}) };
    },

    /**
     * The environment for git commands in a worktree. Isolated, the git dirs
     * are pinned: the agent can rewrite the worktree's `.git` file and its
     * `commondir`, which would point the daemon's git at a repository it
     * controls.
     *
     * @param {WorktreeRef} workspace - The worktree and its git dirs
     * @param {Record<string, string>} [base] - The environment to start from
     * @returns {Record<string, string>} The environment
     */
    worktreeEnv(workspace, base = env) {
      if (!isolated || !workspace.gitDir || !workspace.commonDir) {
        return base;
      }

      return {
        ...base,
        GIT_DIR: workspace.gitDir,
        GIT_COMMON_DIR: workspace.commonDir,
        GIT_WORK_TREE: workspace.root,
      };
    },
  };
};
