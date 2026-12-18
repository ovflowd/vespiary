import { VespiaryError } from '#core/errors.mjs';
import { commandFailure, minimalEnv, runCommand } from '#core/process.mjs';
import { ASKPASS_PASSWORD_ENV } from '#git/constants.mjs';
import { scrubText } from '#services/logs.mjs';

import { GIT_AUTH_ENV, GIT_ERROR_MAX, GIT_TIMEOUTS } from './constants.mjs';

/** @import { GitConfigPair, GitOptions } from './types.d.ts' */

/**
 * The environment git runs with: the caller's, minus every `GIT_*` variable (an
 * inherited GIT_DIR or GIT_COMMON_DIR makes git write into the wrong
 * repository) except the ones that only choose how to authenticate, and never
 * prompting for credentials.
 *
 * @param {Record<string, string | undefined>} env - The environment to reduce
 * @returns {Record<string, string>} The environment for git commands
 */
export const gitEnv = env => {
  const kept = Object.entries(env).filter(
    ([name, value]) =>
      value !== undefined &&
      (!name.startsWith('GIT_') || GIT_AUTH_ENV.includes(name))
  );

  return {
    .../** @type {Record<string, string>} */ (Object.fromEntries(kept)),
    GIT_TERMINAL_PROMPT: '0',
  };
};

/**
 * git configuration passed through the environment (`GIT_CONFIG_COUNT`,
 * `GIT_CONFIG_KEY_<n>`, `GIT_CONFIG_VALUE_<n>`), for git commands run by a
 * process we do not control the arguments of.
 *
 * @param {GitConfigPair[]} pairs - Config keys and values, in order
 * @param {number} [offset] - Number of entries already in the job environment
 * @returns {Record<string, string>} The variables that carry them, or none for
 * no pairs
 */
export const gitConfigEnv = (pairs, offset = 0) => {
  if (pairs.length === 0) {
    return {};
  }

  const entries = pairs.flatMap(([key, value], index) => [
    [`GIT_CONFIG_KEY_${offset + index}`, key],
    [`GIT_CONFIG_VALUE_${offset + index}`, value],
  ]);

  return {
    GIT_CONFIG_COUNT: String(offset + pairs.length),
    ...Object.fromEntries(entries),
  };
};

/**
 * Remote diagnostics can contain arbitrary secrets, even outside headers.
 *
 * @param {string} diagnostic - Transient Git output
 * @returns {string} Public reason
 */
const pushFailure = diagnostic => {
  if (/GH013/.test(diagnostic)) {
    return 'rejected (GH013)';
  }
  if (/hook declined/i.test(diagnostic)) {
    return 'hook declined';
  }
  if (/non-fast-forward|fetch first/i.test(diagnostic)) {
    return 'non-fast-forward';
  }
  if (
    /authentication|permission denied|could not read username|403|401/i.test(
      diagnostic
    )
  ) {
    return 'authentication failed';
  }
  if (
    /could not resolve|unable to access|timed out|connection|network/i.test(
      diagnostic
    )
  ) {
    return 'network error';
  }
  return 'rejected';
};

/**
 * Runs git with an argument array.
 *
 * @param {string[]} args - git's arguments
 * @param {GitOptions} options - Working directory, environment and timeout
 * @returns {Promise<string>} git's stdout
 * @throws {VespiaryError} E_INTERNAL with git's stderr on a non-zero exit
 */
export const git = async (args, options) => {
  const result = await runCommand('git', args, {
    cwd: options.cwd,
    env: options.env,
    timeoutMs: options.timeoutMs ?? GIT_TIMEOUTS.default,
  });
  if (result.code === 0) {
    return result.stdout;
  }

  const password = options.env[ASKPASS_PASSWORD_ENV];
  const diagnostic = commandFailure(result);
  if (args.includes('push') || args.includes('ls-remote')) {
    throw new VespiaryError(
      'E_INTERNAL',
      `git transport failed: ${pushFailure(diagnostic)}`
    );
  }
  const clean = password
    ? diagnostic.replaceAll(password, '[redacted]')
    : diagnostic;
  throw new VespiaryError(
    'E_INTERNAL',
    `git ${args[0] ?? ''} failed: ${scrubText(clean, GIT_ERROR_MAX)}`
  );
};

/**
 * Like `git`, but for probes such as `rev-parse --verify` where a failure is an
 * answer.
 *
 * @param {string[]} args - git's arguments
 * @param {GitOptions} options - Working directory, environment and timeout
 * @returns {Promise<string | null>} git's stdout, or null when it failed
 */
export const gitTry = async (args, options) => {
  try {
    const out = await git(args, options);

    return out;
  } catch {
    return null;
  }
};

/**
 * The environment git runs with: the minimal one, plus what git needs to
 * authenticate.
 *
 * @param {NodeJS.ProcessEnv} baseEnv - The daemon's environment
 * @returns {Record<string, string>} The git environment
 */
export const gitEnvironmentFrom = baseEnv =>
  gitEnv({
    ...minimalEnv(baseEnv),
    ...Object.fromEntries(
      GIT_AUTH_ENV.filter(name => baseEnv[name]).map(name => [
        name,
        baseEnv[name],
      ])
    ),
  });
