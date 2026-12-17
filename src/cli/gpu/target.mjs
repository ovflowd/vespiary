import { userInfo } from 'node:os';

import { invalid } from '#core/errors.mjs';
import { minimalEnv, runCommand } from '#core/process.mjs';

import { GPU_DETECT_TIMEOUT_MS } from '../constants.mjs';

/** @import { GpuHost } from '../types.d.ts' */
/** @import { GpuTarget } from './plan.mjs' */

/**
 * @typedef {object} TargetOptions
 * @property {string | null} user - The user asked for, else the agent user,
 * else null for this one
 * @property {'rootful' | 'rootless' | undefined} docker - The Docker mode
 * asked for, else detected
 * @property {string[]} labels - This node's labels
 * @property {NodeJS.ProcessEnv} env - The environment commands run in
 */

/**
 * Runs a short lookup command.
 *
 * @param {string} command - The executable
 * @param {string[]} args - Its arguments
 * @param {NodeJS.ProcessEnv} env - The environment
 * @returns {Promise<string | null>} Its output, or null when it failed
 */
const lookup = async (command, args, env) => {
  const result = await runCommand(command, args, {
    env: minimalEnv(env),
    timeoutMs: GPU_DETECT_TIMEOUT_MS,
  });

  return result.code === 0 ? result.stdout.trim() : null;
};

/**
 * Whose Docker gets the GPU: the user, its home and groups, and whether its
 * Docker is rootless. Only this user's own Docker can be asked; another
 * user's is rootful unless `--docker rootless` says otherwise.
 *
 * @param {GpuHost} host - What was found
 * @param {TargetOptions} options - The user and Docker mode asked for
 * @returns {Promise<GpuTarget>} The target
 */
export const gpuTarget = async (host, options) => {
  const me = userInfo();
  const user = options.user ?? me.username;
  const self = user === me.username;
  let home = me.homedir;
  if (!self) {
    const entry = await lookup('getent', ['passwd', user], options.env);
    if (!entry) {
      throw invalid(`no local user ${user}`);
    }

    home = entry.split(':')[5] ?? '';
  }

  const groups = await lookup('id', ['-nG', user], options.env);
  const detected = self ? (host.docker.rootless ?? false) : false;

  return {
    user,
    home,
    self,
    rootless: options.docker ? options.docker === 'rootless' : detected,
    userGroups: groups ? groups.split(/\s+/) : [],
    labels: options.labels,
  };
};
