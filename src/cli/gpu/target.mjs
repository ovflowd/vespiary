import { userInfo } from 'node:os';
import { join } from 'node:path';

import { z } from 'zod';

import { invalid } from '#core/errors.mjs';
import { readFileOrNull, readTextFile } from '#core/fs.mjs';
import { minimalEnv, runCommand } from '#core/process.mjs';

import { GPU_DETECT_TIMEOUT_MS, NVIDIA_TOOLKIT } from '../constants.mjs';

/** @import { GpuHost } from '../types.d.ts' */
/** @import { GpuTarget } from './plan.mjs' */

/**
 * @typedef {object} TargetOptions
 * @property {string | null} user - The user asked for, else the agent user,
 * else null for this one
 * @property {'rootful' | 'rootless' | undefined} docker - The Docker mode
 * asked for, else detected
 * @property {string[]} labels - This node's labels
 * @property {string | null} [agentUser] - `executor.agentUser`, if set
 * @property {NodeJS.ProcessEnv} env - The environment commands run in
 * @property {(path: string) => Promise<string | null>} [readText] - Reads a
 * file, null when it can't, for tests
 */

/** The part of Docker's daemon.json that says which runtimes it has. */
const daemonJsonSchema = z.looseObject({
  runtimes: z.record(z.string(), z.unknown()).optional(),
});

/**
 * Whether a Docker daemon.json already registers NVIDIA's runtime, which
 * `nvidia-ctk runtime configure` writes. Unreadable or invalid counts as no,
 * so the plan configures it rather than skip a step it needs.
 *
 * @param {string | null} text - The file's text
 * @returns {boolean} True when it has an `nvidia` runtime
 */
export const hasNvidiaRuntime = text => {
  if (!text) {
    return false;
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return false;
  }

  const config = daemonJsonSchema.safeParse(parsed);

  return config.success && Boolean(config.data.runtimes?.nvidia);
};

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
 * A file in another user's home, null when it can't be read: the file itself,
 * never what a link or a pipe there leads to.
 *
 * @param {string} path - The file
 * @returns {Promise<string | null>} Its text
 */
const readTheirs = async path => {
  try {
    const text = await readTextFile(path);

    return text;
  } catch {
    return null;
  }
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
  const rootless = options.docker ? options.docker === 'rootless' : detected;
  const daemonJson = rootless
    ? join(home, '.config', 'docker', 'daemon.json')
    : NVIDIA_TOOLKIT.daemonJson;
  const read = rootless && !self ? readTheirs : readFileOrNull;
  const daemonText = await (options.readText ?? read)(daemonJson);

  return {
    user,
    home,
    self,
    rootless,
    runtimeConfigured: hasNvidiaRuntime(daemonText),
    userGroups: groups ? groups.split(/\s+/) : [],
    labels: options.labels,
    agentUser: Boolean(options.agentUser) && user === options.agentUser,
  };
};
