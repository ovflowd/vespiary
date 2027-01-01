import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';

import { HARDENED_GIT, OFFLINE_GIT, OWN_GIT } from './constants.mjs';
import { PermanentJobError } from './errors.mjs';
import { useJail } from './git-jail/index.mjs';
import { git, gitTry } from './git.mjs';
import { MERGES, refuseMovedTwice } from './submodule-moves.mjs';

/**
 * @import {
 *   GitOptions,
 *   Workspace,
 *   WorkspaceContext,
 *   WorkspaceManagerDeps,
 *   WorktreeRef,
 * } from './types.d.ts'
 */

const LEAVE_OUT = '--ignore-submodules=dirty';

/** Commands that run `git status` in each submodule and have no option for it. */
export const REFUSED = new Set([
  'add',
  'am',
  'checkout',
  'describe',
  'merge',
  'pull',
  'rebase',
  'revert',
  'rm',
  'stash',
  'submodule',
  'switch',
]);

/**
 * What keeps a command from running `git status` inside each repository in a
 * checkout. Set as config, it would lose to a `.gitmodules` file. Without its
 * option, `commit` shows a status if there is nothing to commit.
 *
 * @type {Partial<Record<string, string>>}
 */
const STAY_OUT = {
  status: LEAVE_OUT,
  diff: LEAVE_OUT,
  'diff-files': LEAVE_OUT,
  'diff-index': LEAVE_OUT,
  commit: '--allow-empty',
};

/**
 * Keeps git from fetching missing commits there. The second is for Git before
 * 2.45.
 */
const NO_FETCH = {
  GIT_NO_LAZY_FETCH: '1',
  GIT_ALLOW_PROTOCOL: randomUUID(),
};

/** A commit would also start this, for all checkouts of the repository. */
const NO_UPKEEP = ['-c', 'maintenance.auto=false', '-c', 'gc.auto=0'];

/**
 * @param {string[]} args - git's arguments
 * @returns {number} Where the command is
 */
const commandAt = args =>
  args.findIndex((arg, i) => !arg.startsWith('-') && args[i - 1] !== '-c');

/**
 * Git never starts in a repository of a checkout. Only the commit of such a
 * repository counts, not what else changed in it.
 *
 * @param {string[]} args - git's arguments
 * @param {GitOptions} options - Working directory, environment and timeout
 * @returns {[string[], GitOptions]} Both, for a checkout an agent can write
 */
const stayOut = (args, options) => {
  const at = commandAt(args);
  const command = args[at];
  if (REFUSED.has(command)) {
    throw new Error(
      `git ${command} runs git in each submodule: see stage-files.mjs`
    );
  }
  const option = STAY_OUT[command];

  const own = option ? args.toSpliced(at + 1, 0, option) : args;

  return [
    command === 'commit' ? [...NO_UPKEEP, ...own, '--quiet'] : own,
    MERGES.has(command)
      ? { ...options, env: { ...options.env, ...NO_FETCH } }
      : options,
  ];
};

/** Read changed paths as the check user under the wrapper's supervisor.
 * @param {string[]} args - Path query
 * @param {Record<string,string>} env - Check environment
 * @returns {{command:string,args:string[],env:Record<string,string>}} Offline checkout probe */
export function checkoutProbe(args, env) {
  const [guarded, options] = stayOut(args, { env });
  return {
    command: 'git',
    args: [...HARDENED_GIT, ...guarded],
    env: { ...options.env, ...OFFLINE_GIT },
  };
}

/**
 * What git says if it lacks files or folders. A damaged repository can be the
 * reason for some of it too.
 */
const LACKING =
  /from promisor remote|Could not read [0-9a-f]{40}|terminated by SIGPIPE|exit code 141/;

/**
 * The remote from which a partial clone gets what it lacks.
 *
 * @param {GitOptions} options - The checkout
 * @returns {Promise<string | undefined>} Its name, or none for a full clone
 */
const promisorOf = async options => {
  const key = String.raw`^(remote\..*\.promisor|extensions\.partialclone)$`;
  const found = await gitTry(
    [...HARDENED_GIT, 'config', '--get-regexp', key],
    options
  );
  const names =
    /^(?:remote\.(.*)\.promisor true|extensions\.partialclone (.*))$/m;
  const [, remote, extension] = names.exec(found ?? '') ?? [];

  return remote ?? extension;
};

/**
 * Runs a merge, which cannot fetch what a partial clone lacks: git's `fetch`
 * reads the setting before it asks which transports it may use. If it ends
 * before it has read all ids, git ends with SIGPIPE and says nothing.
 *
 * @template T
 * @param {string[]} args - git's arguments
 * @param {GitOptions} options - The checkout
 * @param {(args: string[], options: GitOptions) => Promise<T>} start - Runs git
 * @returns {Promise<T>} What it returned
 */
const merge = async (args, options, start) => {
  const command = args[commandAt(args)];
  /**
   * @param {string[]} before - What git runs first
   * @returns {Promise<string>}
   * A Git runner with the checkout's fixed arguments and environment.
   */
  const run = before => git([...HARDENED_GIT, ...before], options);
  try {
    await refuseMovedTwice(run, command, args);
    const result = await start(['-c', 'fetch.bundleURI=', ...args], options);

    return result;
  } catch (error) {
    if (error instanceof PermanentJobError || !LACKING.test(String(error))) {
      throw error;
    }

    const remote = await promisorOf(options);
    if (!remote) {
      throw error;
    }

    const folder = dirname(options.env.GIT_COMMON_DIR ?? '');
    throw new PermanentJobError(
      `This merge needs files that the partial clone ${folder} does not have. Make it a full clone, which downloads the whole repository from ${remote}, then retry the job: ${OWN_GIT} says how`,
      { cause: error }
    );
  }
};

/**
 * Keeps a commit from looking for commits of submodules when it applies a
 * stash.
 *
 * @template T
 * @template {Pick<GitOptions, 'env'>} O
 * @param {string[]} args - git's arguments
 * @param {O} options - The checkout
 * @param {(args: string[], options: O) => Promise<T>} commit - Runs git
 * @returns {Promise<T>} What it returned
 */
export const commitAlone = (args, options, commit) =>
  commit(['-c', 'fetch.bundleURI=', ...args], {
    ...options,
    env: { ...options.env, ...NO_FETCH },
  });

/**
 * The environment for git commands in a worktree that jobs of another user work
 * in, with its git dirs pinned.
 *
 * @param {WorktreeRef} workspace - The worktree and its git dirs
 * @param {Record<string, string>} env - The environment to start from
 * @returns {Record<string, string>} The environment
 */
export const pinnedEnv = ({ root, gitDir, commonDir }, env) =>
  gitDir && commonDir
    ? {
        ...env,
        GIT_DIR: gitDir,
        GIT_COMMON_DIR: commonDir,
        GIT_WORK_TREE: root,
      }
    : env;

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
  cloneState = async () => {},
}) => {
  if (isolated) {
    useJail(paths);
  }
  /** @type {Map<string, string>} */
  const gitDirs = new Map();
  /** @type {Map<string, string>} */
  const sources = new Map();
  /** @type {WorkspaceContext['tips']} */
  const tips = new Map();
  /** @type {Set<string>} */
  const scanned = new Set();
  /**
   * @template T
   * @param {(args: string[], options: GitOptions) => Promise<T>} start - Starts
   * git
   * @returns {(args: string[], options: GitOptions) => Promise<T>} The same,
   * safe in a checkout an agent can write
   */
  const safe = start => async (args, options) => {
    if (!isolated) {
      return start(args, options);
    }

    const [own, at] = stayOut(args, options);
    const all = [...HARDENED_GIT, ...own];
    const command = args[commandAt(args)];
    if (command === 'commit') {
      return commitAlone(all, at, start);
    }

    return MERGES.has(command) ? merge(all, at, start) : start(all, at);
  };
  const run = safe(git);
  const probe = safe(gitTry);

  return {
    paths,
    env,
    log,
    isolated,
    cloneState,
    gitDirs,
    sources,
    tips,
    scanned,

    /**
     * Runs git, failing on a non-zero exit.
     *
     * @param {string[]} args - git's arguments
     * @param {GitOptions} options - Working directory, environment and timeout
     * @returns {Promise<string>} git's stdout
     */
    run: async (args, options) => run(args, options),

    /**
     * Runs git as a probe.
     *
     * @param {string[]} args - git's arguments
     * @param {GitOptions} options - Working directory, environment and timeout
     * @returns {Promise<string | null>} git's stdout, or null when it failed
     */
    probe: async (args, options) => probe(args, options),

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
    worktreeEnv: (workspace, base = env) =>
      isolated || workspace.pinned ? pinnedEnv(workspace, base) : base,
  };
};

/** Resolve the trusted environment afresh for each worktree operation.
 * @param {WorkspaceContext} context - Trusted Git runner
 * @param {Workspace} workspace - Active checkout
 * @returns {GitOptions} Working directory and pinned environment
 */
export const worktreeOptions = (context, workspace) => ({
  cwd: workspace.root,
  env: context.worktreeEnv(workspace),
});
