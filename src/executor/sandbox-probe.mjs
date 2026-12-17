import { minimalEnv, runCommand } from '#core/process.mjs';

import {
  COMMAND_PROBE_TIMEOUT_MS,
  SANDBOX_PROBE_STDERR_MAX,
} from './constants.mjs';

/** @import { SandboxProbe } from './types.d.ts' */

/**
 * What the probe asks bubblewrap to do: create a user namespace, the step
 * AppArmor refuses on Ubuntu 24.04 without a profile ("setting up uid map:
 * Permission denied"), and run `true` in it. Nothing more (no `--proc`), so a
 * failure points at user namespaces and not at mounts Codex sets up its own
 * way.
 */
const BWRAP_PROBE_ARGS = Object.freeze([
  '--unshare-user',
  '--ro-bind',
  '/',
  '/',
  '--',
  'true',
]);

/**
 * Runs bubblewrap, Codex's sandbox, as the current user, to see whether it can
 * create a user namespace here.
 *
 * @param {NodeJS.ProcessEnv} env - The environment, for PATH
 * @returns {Promise<SandboxProbe>} How bwrap exited, and what it printed
 */
export const probeSandbox = async env => {
  const result = await runCommand('bwrap', [...BWRAP_PROBE_ARGS], {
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
