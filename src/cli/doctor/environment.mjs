import { constants } from 'node:fs';
import { access, stat, statfs } from 'node:fs/promises';

import { loadBootstrapConfig } from '#config/bootstrap.mjs';
import { isNotFound } from '#core/fs.mjs';
import { runCommand } from '#core/process.mjs';
import { oldGitProblem } from '#executor/git-version.mjs';
import { deployedProblems, RECOVERY } from '#security/deployed-hooks.mjs';

import { GIB, LOW_DISK_GIB, MIN_NODE_VERSION } from '../constants.mjs';
import { which } from '../system.mjs';

/** @import { BootstrapConfig } from '#config/types.d.ts' */
/** @import { Check } from '../types.d.ts' */

/**
 * The tools doctor looks for: id, binary, version arguments, whether required.
 */
const TOOLS = /** @type {const} */ ([
  ['git', 'git', ['--version'], true],
  ['tmux', 'tmux', ['-V'], false],
]);

/**
 * Whether a Node.js version is recent enough for Vespiary.
 *
 * @param {string} version - A version such as `24.12.0`
 * @returns {boolean} True when it is at least the minimum
 */
export const nodeVersionOk = version => {
  const [major = 0, minor = 0] = version.split('.').map(Number);
  const [minMajor = 0, minMinor = 0] = MIN_NODE_VERSION;

  return major > minMajor || (major === minMajor && minor >= minMinor);
};

/**
 * The check of the running Node.js version.
 *
 * @returns {Check} The check
 */
export const nodeCheck = () => {
  const node = process.versions.node;
  const ok = nodeVersionOk(node);

  return {
    id: 'node',
    label: 'Node.js',
    status: ok ? 'ok' : 'fail',
    detail: ok
      ? `v${node}`
      : `v${node}; Vespiary needs >= ${MIN_NODE_VERSION.join('.')}`,
  };
};

/**
 * The version line a tool prints.
 *
 * @param {string} binary - The tool's name
 * @param {readonly string[]} args - Its version arguments
 * @param {NodeJS.ProcessEnv} env - The environment it runs in
 * @returns {Promise<string | null>} The version, or null when it is missing
 */
const toolVersion = async (binary, args, env) => {
  const path = await which(binary, env);

  if (!path) {
    return null;
  }

  const result = await runCommand(path, [...args], { env });

  return result.code === 0 ? result.stdout.trim() : null;
};

/**
 * Checks for git (required) and tmux (optional). An old git only warns: a
 * cluster update rolls back when doctor fails, and the node still runs jobs.
 *
 * @param {NodeJS.ProcessEnv} env - The environment the tools run in
 * @param {Pick<BootstrapConfig, 'cluster'> | null} [config] - The kind of node
 * @returns {Promise<Check[]>} One check per tool
 */
export const toolChecks = async (env, config) => {
  const { mode, capabilities } = config?.cluster ?? {};
  const runsJobs =
    mode !== 'satellite' || (capabilities ?? ['agents']).includes('agents');
  /** @type {Check[]} */
  const checks = [];

  for (const [id, binary, args, required] of TOOLS) {
    const version = await toolVersion(binary, args, env);

    if (version) {
      const problem = id === 'git' && runsJobs ? oldGitProblem(version) : null;
      checks.push({
        id,
        label: binary,
        status: problem ? 'warn' : 'ok',
        detail: problem ?? version,
      });
    } else if (required) {
      checks.push({
        id,
        label: binary,
        status: 'fail',
        detail: `${binary} not found on PATH`,
      });
    } else {
      checks.push({
        id,
        label: binary,
        status: 'warn',
        detail: `${binary} not found: the orchestrator can only run headless`,
      });
    }
  }

  return checks;
};

/**
 * Loads the bootstrap config and checks it was found.
 *
 * @param {{ env: NodeJS.ProcessEnv, home?: string, configFile?: string }}
 * options - The environment and the home or config file to use
 * @returns {Promise<{ config: BootstrapConfig | null, check: Check }>} The
 * config (null when it does not load) and its check
 */
export const configCheck = async options => {
  try {
    const config = await loadBootstrapConfig(options);
    const found = config.configFileFound;

    return {
      config,
      check: {
        id: 'config',
        label: 'config',
        status: found ? 'ok' : 'warn',
        detail: found
          ? config.configFile
          : `${config.configFile} not found (defaults apply); run vespiary init`,
      },
    };
  } catch (error) {
    return {
      config: null,
      check: {
        id: 'config',
        label: 'config',
        status: 'fail',
        detail: /** @type {Error} */ (error).message,
      },
    };
  }
};

/**
 * Kubernetes mounts secrets read-only and owned by root, so the pod's user
 * reads them through fsGroup: group read is the tightest mode that works
 * there, and nobody can loosen it from inside the pod.
 *
 * @param {string} path - The file
 * @returns {Promise<boolean>} True when it sits on a read-only mount
 */
const readOnlyMount = async path => {
  try {
    await access(path, constants.W_OK);

    return false;
  } catch (error) {
    return /** @type {NodeJS.ErrnoException} */ (error).code === 'EROFS';
  }
};

/**
 * What is wrong with a path's permissions.
 *
 * @param {string} path - The file or directory
 * @param {number} mode - The loosest mode it may have
 * @returns {Promise<string | null>} The problem, or null when it is fine
 */
const permissionProblem = async (path, mode) => {
  try {
    const info = await stat(path);
    const loose = info.mode & 0o077 & ~mode;

    if (loose === 0) {
      return null;
    }

    if (loose === 0o040) {
      const readOnly = await readOnlyMount(path);

      if (readOnly) {
        return null;
      }
    }

    return `${path} is ${(info.mode & 0o777).toString(8)} (want ${mode.toString(8)})`;
  } catch (error) {
    return isNotFound(error)
      ? `${path} does not exist (run vespiary init)`
      : `${path}: ${/** @type {Error} */ (error).message}`;
  }
};

/**
 * Checks the home directory and the master key are not readable by others.
 *
 * @param {BootstrapConfig} config - The bootstrap config
 * @returns {Promise<Check>} The check
 */
export const permissionsCheck = async config => {
  // With executor.agentUser, the agent user's group passes through the home
  // (0710) to reach job directories.
  const homeMode = config.executor.agentUser ? 0o710 : 0o700;
  /** @type {[string, number][]} */
  const expected = [[config.home, homeMode]];

  if ('file' in config.masterKey) {
    expected.push([config.masterKey.file, 0o600]);
  }

  /** @type {string[]} */
  const problems = [];

  for (const [path, mode] of expected) {
    const problem = await permissionProblem(path, mode);

    if (problem) {
      problems.push(problem);
    }
  }

  return {
    id: 'permissions',
    label: 'permissions',
    status: problems.length ? 'warn' : 'ok',
    detail: problems.length
      ? problems.join('; ')
      : `home ${homeMode.toString(8)}, master key 0600`,
  };
};

/**
 * Checks there is room for worktrees and logs under the home directory.
 *
 * @param {string} home - The home directory
 * @returns {Promise<Check>} The check
 */
export const diskCheck = async home => {
  try {
    const info = await statfs(home);
    const free = Number(info.bavail) * Number(info.bsize);
    const low = free < LOW_DISK_GIB * GIB ? 'warn' : 'ok';

    return {
      id: 'disk',
      label: 'disk',
      status: free < GIB ? 'fail' : low,
      detail: `${(free / GIB).toFixed(1)} GiB free under ${home}`,
      data: { free },
    };
  } catch (error) {
    return {
      id: 'disk',
      label: 'disk',
      status: 'warn',
      detail: /** @type {Error} */ (error).message,
    };
  }
};

/**
 * @param {string} home - The daemon home
 * @param {string|null} user - The daemon account
 * @param {string|null} agent - The job account
 * @returns {Promise<Check>} Health of deployed commands
 */
export const gateCheck = async (home, user = null, agent = null) => {
  const problems = await deployedProblems(home, user, agent);
  return {
    id: 'orchestrator-gate',
    label: 'Claude Code hooks',
    status: problems.length ? 'fail' : 'ok',
    detail: problems.length
      ? [...problems, RECOVERY].join(' ')
      : 'No broken deployed hooks found',
  };
};
