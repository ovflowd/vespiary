import { runCommand } from '#core/process.mjs';

import { DETECT_TIMEOUT_MS, VERSION_PATTERN } from './constants.mjs';
import { firstLine } from './utils.mjs';

/** @import { DetectOptions, DetectResult } from './types.d.ts' */

/**
 * Runs `<command> --version` and reports whether the CLI is installed.
 *
 * @param {string} command - The CLI to probe
 * @param {Record<string, string> | undefined} env - Environment of the probe
 * @param {string[]} [args] - Arguments that print the version
 * @returns {Promise<DetectResult>} Whether it is installed, with its version or
 * why not
 */
export const detectVersion = async (command, env, args = ['--version']) => {
  const result = await runCommand(command, args, {
    env,
    timeoutMs: DETECT_TIMEOUT_MS,
  });
  if (result.code === null) {
    return {
      installed: false,
      detail:
        result.errorCode === 'ENOENT'
          ? `${command} not found on PATH`
          : `${command}: ${result.error}`,
    };
  }

  const output = `${result.stdout}\n${result.stderr}`.trim();
  if (result.code !== 0) {
    return {
      installed: true,
      detail: firstLine(output) || `exit code ${result.code}`,
    };
  }

  const version = VERSION_PATTERN.exec(output)?.[0];

  return version
    ? { installed: true, version }
    : { installed: true, detail: firstLine(output) };
};

/**
 * Runs a CLI's own command and tells whether it exited cleanly.
 *
 * @param {string} command - The CLI to run
 * @param {string[]} args - Arguments of the check
 * @param {Record<string, string> | undefined} env - Environment of the check
 * @returns {Promise<{ ok: boolean, output: string }>} Exit status and combined
 * output
 */
export const probeCommand = async (command, args, env) => {
  const result = await runCommand(command, args, {
    env,
    timeoutMs: DETECT_TIMEOUT_MS,
  });

  return { ok: result.code === 0, output: `${result.stdout}${result.stderr}` };
};

/**
 * Detects a CLI that reports its login state through a status subcommand.
 *
 * @param {{ fallback: string, statusArgs: string[] }} cli - Default command
 * name and the login status arguments
 * @param {DetectOptions} opts - The command, settings and environment to detect
 * with
 * @returns {Promise<DetectResult>} Installation, version and whether it is
 * signed in
 */
export const detectWithLogin = async (cli, opts) => {
  const command = opts.command ?? opts.settings?.command ?? cli.fallback;
  const found = await detectVersion(command, opts.env);
  if (!found.installed) {
    return found;
  }

  const status = await probeCommand(command, cli.statusArgs, opts.env);

  return { ...found, authenticated: status.ok };
};
