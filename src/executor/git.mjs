import { VespiaryError } from '#core/errors.mjs';
import { commandFailure, minimalEnv, runCommand } from '#core/process.mjs';
import { scrubText } from '#core/scrub.mjs';
import { ASKPASS_PASSWORD_ENV, WORKFLOW_PERMISSION } from '#git/constants.mjs';

import {
  GIT_AUTH_ENV,
  GIT_ERROR_MAX,
  GIT_TIMEOUTS,
  HARDENED_GIT,
} from './constants.mjs';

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
 * @param {string} [root] - Trusted workspace root
 * @returns {GitConfigPair[]} Scoped ownership and hook settings for child processes
 */
export const workspaceConfig = root =>
  root
    ? [
        ['safe.directory', ''],
        ['safe.directory', root],
        ['core.hooksPath', '/dev/null'],
      ]
    : [['core.hooksPath', '/dev/null']];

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
  // The host knows the login or the key and still refuses it, so waiting does
  // not help. A body can mention authentication all the same.
  if (/permission denied|\b403\b/i.test(diagnostic)) {
    return 'permission denied';
  }
  if (/authentication|could not read username|\b401\b/i.test(diagnostic)) {
    return 'authentication failed';
  }
  if (
    /could not resolve|unable to access|timed out|connection|network|no route to host|does not appear to be a git repository/i.test(
      diagnostic
    )
  ) {
    return 'network error';
  }
  return 'rejected';
};

/** Git reports receive-pack status on stdout with --porcelain, and
 * provider explanations on stderr. Never include the transport URL or hints.
 * @param {string} stdout - Porcelain records
 * @param {string} stderr - Diagnostics
 * @param {string} [password] - Transport credential
 */
function refusal(stdout, stderr, password) {
  const status = /^!\t[^\n\t]+\t(.+)$/m.exec(
    scrubText(stdout, Infinity, password)
  )?.[1];
  const messages = scrubText(stderr, Infinity, password)
    .split(/\r?\n/)
    .filter(line => /^remote:\s+\S/.test(line))
    .map(line => line.slice(7).trim());
  const detail = [status, ...messages]
    .filter(Boolean)
    .join(' ')
    .replaceAll(/[\p{Cc}\p{Cf}]/gu, ' ');
  if (
    /refusing to allow .*workflow|workflow.*(?:permission|scope)/i.test(detail)
  ) {
    return `${WORKFLOW_PERMISSION} ${detail.slice(0, GIT_ERROR_MAX)}`;
  }
  // A ref the server refused is final. Otherwise the transport's own error
  // decides, since an HTTP error body is also printed as `remote:` lines.
  const refused = status && /^\[(?:remote )?rejected\]/.test(status);
  // A repository name can contain words such as "network".
  const errors = stderr.replaceAll(/'[^'\s]*[/:][^'\s]*'|\w+:\/\/\S+/g, '');
  const reason = pushFailure(refused ? detail : `${detail}\n${errors}`);
  return detail ? `${reason}: ${detail.slice(0, GIT_ERROR_MAX)}` : reason;
}

/** A merge-tree conflict is distinct from a Git invocation failure. */
export class MergeConflictError extends VespiaryError {
  /** @param {string} tree - Git's merge result including conflict markers
   * @param {string[]} entries - Unmerged index records */
  constructor(tree, entries = []) {
    super('E_INTERNAL', 'Reviewed changes conflict with target');
    this.tree = tree;
    this.entries = entries;
  }
}

/** A grep with no matches exits 1. Inspection errors must still propagate.
 * @param {number|null} code - Git exit status
 * @param {GitOptions} options - Command options */
const succeeded = (code, options) =>
  code === 0 || (options.allowNoMatch && code === 1);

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
    input: options.input,
    env: options.env,
    timeoutMs: options.timeoutMs ?? GIT_TIMEOUTS.default,
  });
  if (succeeded(result.code, options)) {
    return result.stdout;
  }

  // diff --check reports diagnostics on stdout with exit status 2.
  if (result.code === 2 && args.includes('diff') && args.includes('--check')) {
    return result.stdout;
  }

  // merge-tree leaves the index untouched. A conflicted merge exits 1
  // and prints the resulting tree before any unmerged entries.
  if (
    result.code === 1 &&
    args.some(
      (arg, i) => arg === 'merge-tree' && args[i + 1] === '--write-tree'
    ) &&
    /^(?:[a-f0-9]{40}|[a-f0-9]{64})[\n\0]/.test(result.stdout)
  ) {
    const [tree, ...entries] = result.stdout.split(
      args.includes('-z') ? '\0' : '\n'
    );
    throw new MergeConflictError(tree, entries.filter(Boolean));
  }

  const password = options.env[ASKPASS_PASSWORD_ENV];
  const diagnostic = commandFailure(result);
  if (args.includes('push') || args.includes('ls-remote')) {
    throw new VespiaryError(
      'E_INTERNAL',
      `git transport failed: ${refusal(result.stdout, result.stderr || diagnostic, password)}`
    );
  }
  const command = args.find((arg, i) => arg !== '-c' && args[i - 1] !== '-c');
  throw new VespiaryError(
    'E_INTERNAL',
    `git ${command ?? ''} failed: ${scrubText(diagnostic, GIT_ERROR_MAX, password)}`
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

/** @param {string} id - Job
 * @param {string} commit - Saved object
 * @returns {string} Where its recovery ref is */
export const recoveryName = (id, commit) =>
  `refs/vespiary/unpushed/${id}/${commit}`;

/** Keep detached work reachable until the successful push has been recorded.
 * @param {GitOptions} options - Original repository
 * @param {string} id - Job
 * @param {string} commit - Saved object
 * @param {boolean} [remove] - Release only this exact object
 */
export const recoveryRef = (options, id, commit, remove = false) =>
  gitTry(
    [
      ...HARDENED_GIT,
      'update-ref',
      '--no-deref',
      ...(remove ? ['-d'] : []),
      recoveryName(id, commit),
      commit,
    ],
    options
  );
