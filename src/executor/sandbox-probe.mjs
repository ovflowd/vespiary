import { minimalEnv, runCommand } from '#core/process.mjs';

import {
  COMMAND_PROBE_TIMEOUT_MS,
  SANDBOX_PROBE_STDERR_MAX,
} from './constants.mjs';

/** @import { SandboxProbe } from './types.d.ts' */

/** @type {'mount' | 'shared' | undefined} */
let detectedProcMode;

/**
 * Keep host processes out of /proc and drop mount capabilities. Only the
 * attempt directory is writable on the host. A fresh /proc in a new PID
 * namespace (`mount`) is not allowed under some sandboxes, systemd's
 * ProtectProc= and CI runners among them; there the already restricted /proc
 * is shared read-only (`shared`), which those sandboxes already limit.
 *
 * @param {string[]} roots - Private writable directories
 * @param {string[]} argv - Program and arguments
 * @param {'mount' | 'shared'} [mode] - How /proc is provided
 * @returns {string[]} Bubblewrap arguments
 */
export const restrictWrites = (
  roots,
  argv,
  mode = detectedProcMode ?? 'mount'
) => [
  '--die-with-parent',
  '--unshare-user',
  ...(mode === 'mount' ? ['--unshare-pid'] : []),
  '--cap-drop',
  'ALL',
  '--ro-bind',
  '/',
  '/',
  '--dev',
  '/dev',
  ...(mode === 'mount' ? ['--proc', '/proc'] : ['--ro-bind', '/proc', '/proc']),
  ...roots.flatMap(root => ['--bind', root, root]),
  '--',
  ...argv,
];

/**
 * Finds out how this host lets bubblewrap provide /proc, once per process:
 * a fresh mount where it is allowed, the shared restricted /proc where
 * mounting it is refused.
 *
 * @param {NodeJS.ProcessEnv} env - The environment, for PATH
 * @returns {Promise<'mount' | 'shared'>} The mode that worked, or `mount`
 */
export const detectProcMode = async env => {
  if (detectedProcMode) {
    return detectedProcMode;
  }

  for (const mode of /** @type {const} */ (['mount', 'shared'])) {
    const result = await runCommand(
      'bwrap',
      restrictWrites([], ['true'], mode),
      { env: minimalEnv(env), timeoutMs: COMMAND_PROBE_TIMEOUT_MS }
    );
    if (result.code === 0) {
      detectedProcMode = mode;

      return mode;
    }

    if (!/mount proc/i.test(result.error ?? result.stderr)) {
      break;
    }
  }

  return 'mount';
};

/**
 * A command wrapped in bubblewrap with only the given directories writable,
 * or unchanged when the sandbox is not wanted.
 *
 * @param {string[]} roots - Private writable directories
 * @param {{ command: string, args: string[] }} invocation - The program and
 * its arguments
 * @param {NodeJS.ProcessEnv} env - The environment, for PATH
 * @param {boolean} [enabled] - Whether to sandbox at all
 * @returns {Promise<{ command: string, args: string[] }>} What to run
 */
export const sandboxedCommand = async (
  roots,
  invocation,
  env,
  enabled = true
) => {
  if (!enabled) {
    return invocation;
  }

  const mode = await detectProcMode(env);

  return {
    command: 'bwrap',
    args: restrictWrites(roots, [invocation.command, ...invocation.args], mode),
  };
};

/**
 * Runs bubblewrap, Codex's sandbox, as the current user, to see whether it can
 * create a user namespace here.
 *
 * @param {NodeJS.ProcessEnv} env - The environment, for PATH
 * @returns {Promise<SandboxProbe>} How bwrap exited, and what it printed
 */
export const probeSandbox = async env => {
  const mode = await detectProcMode(env);
  const result = await runCommand('bwrap', restrictWrites([], ['true'], mode), {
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
