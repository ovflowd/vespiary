import { minimalEnv, runCommand } from '#core/process.mjs';

import {
  COMMAND_PROBE_TIMEOUT_MS,
  SANDBOX_PROBE_STDERR_MAX,
} from './constants.mjs';

/** @import { SandboxProbe } from './types.d.ts' */

/**
 * Keep host processes out of /proc and drop mount capabilities. Only the
 * attempt directory is writable on the host.
 *
 * @param {string[]} roots - Private writable directories
 * @param {string[]} argv - Program and arguments
 * @returns {string[]} Bubblewrap arguments
 */
export const restrictWrites = (roots, argv) => [
  '--die-with-parent',
  '--unshare-user',
  '--unshare-pid',
  '--cap-drop',
  'ALL',
  '--ro-bind',
  '/',
  '/',
  '--dev',
  '/dev',
  '--proc',
  '/proc',
  ...roots.flatMap(root => ['--bind', root, root]),
  '--',
  ...argv,
];

/**
 * Runs bubblewrap, Codex's sandbox, as the current user, to see whether it can
 * create a user namespace here.
 *
 * @param {NodeJS.ProcessEnv} env - The environment, for PATH
 * @returns {Promise<SandboxProbe>} How bwrap exited, and what it printed
 */
export const probeSandbox = async env => {
  const result = await runCommand('bwrap', restrictWrites([], ['true']), {
    env: minimalEnv(env),
    timeoutMs: COMMAND_PROBE_TIMEOUT_MS,
  });

  return {
    code: result.code,
    errorCode: result.errorCode ?? null,
    stderr: (result.error ?? result.stderr)
      .trim()
      .slice(0, SANDBOX_PROBE_STDERR_MAX),
  };
};
