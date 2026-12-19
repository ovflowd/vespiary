import { detectVersion, missingVersion, probeCommand } from '../detect.mjs';

/** @import { DetectOptions, DetectResult } from '../types.d.ts' */

/**
 * Detects Grok Build, which prints a version for `--version` and names the
 * `streaming-json` format in its `--help`. Another program called `grok`
 * (there are community CLIs) fails that check.
 *
 * @param {string} command - The command to probe
 * @param {Record<string, string> | undefined} env - Environment of the probe
 * @returns {Promise<DetectResult>} Grok Build's version, or why it is not there
 */
const detectGrokBuild = async (command, env) => {
  const found = await detectVersion(command, env);
  if (!found.installed) {
    return found;
  }

  const help = await probeCommand(command, ['--help'], env);
  if (help.missing) {
    return missingVersion(command);
  }
  if (help.failure) {
    return { installed: false, detail: help.failure, errorCode: 'EXEC_FAILED' };
  }
  if (!help.output.includes('streaming-json')) {
    return {
      installed: false,
      detail: `${command} is not Grok Build (no streaming-json output format)`,
    };
  }

  if (
    !help.ok ||
    !['--prompt-file', '--permission-mode', '--cwd'].every(flag =>
      help.output.includes(flag)
    )
  ) {
    return {
      installed: false,
      detail: `${command} lacks Grok Build job flags`,
    };
  }
  return { ...found, via: 'cli' };
};

/**
 * Detects the backend `via` asks for; with `via: auto`, Grok Build first and
 * OpenCode when Grok Build is not installed.
 *
 * @param {DetectOptions} opts - Command, settings and environment
 * @returns {Promise<DetectResult>} What was found, with the backend in `via`
 */
export const detectGrok = async opts => {
  const settings = opts.settings ?? { via: 'auto' };
  if (settings.via !== 'opencode') {
    const cli = await detectGrokBuild(
      opts.command ?? settings.command ?? 'grok',
      opts.env
    );
    if (
      cli.installed ||
      cli.errorCode === 'EXEC_FAILED' ||
      settings.via === 'cli'
    ) {
      return cli;
    }
  }

  const viaOpencode = await detectVersion(
    opts.allProviders?.opencode?.command ?? 'opencode',
    opts.env
  );

  return viaOpencode.installed
    ? { ...viaOpencode, via: 'opencode' }
    : viaOpencode;
};
