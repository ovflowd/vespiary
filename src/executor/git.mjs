/** @import { JailedCommand } from './git-jail/index.mjs' */

import { REAL_COMMITS_ENV } from '#core/constants.mjs';
import { VespiaryError } from '#core/errors.mjs';
import {
  commandFailure,
  execFileAsync,
  minimalEnv,
  runCommand,
} from '#core/process.mjs';
import { scrubText } from '#core/scrub.mjs';
import { cutText } from '#core/text.mjs';
import { ASKPASS_PASSWORD_ENV, WORKFLOW_PERMISSION } from '#git/constants.mjs';

import {
  DURABLE_WRITES,
  GIT_AUTH_ENV,
  GIT_ERROR_MAX,
  GIT_TIMEOUTS,
  HARDENED_GIT,
  REAL_OBJECTS,
} from './constants.mjs';
import { jailed, JailError } from './git-jail/index.mjs';
import { NoRepositoryError } from './git-jail/places.mjs';
import { GitFailure, shownGit } from './git-said.mjs';

/** @import { CommandResult } from '#core/types.d.ts' */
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
    ...REAL_COMMITS_ENV,
  };
};

/**
 * @param {string} [root] - Trusted workspace root
 * @param {boolean} [writes] - Whether the job changes the repository
 * @returns {GitConfigPair[]} Scoped ownership and settings for child processes
 */
export const workspaceConfig = (root, writes = false) => {
  /** @type {GitConfigPair[]} */
  const owner = root
    ? [
        ['safe.directory', ''],
        ['safe.directory', root],
      ]
    : [];
  return [
    ...owner,
    ['core.hooksPath', '/dev/null'],
    // Git turns it on by itself once a repository has recorded resolutions.
    ['rerere.enabled', 'false'],
    // A writing job's gc and repack must keep the multi-pack-index true to the
    // packs. A forged one misleads only what that job makes, which reviews and
    // checks read from the objects, and whoever can forge it can delete the
    // objects too.
    ...REAL_OBJECTS.filter(([key]) => !writes || key !== 'core.multiPackIndex'),
    // Only what a job writes is kept. Checks and setup run git in throwaway
    // places, where waiting for the disk would slow a project's own tests.
    ...(writes ? DURABLE_WRITES : []),
  ];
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
 * For a git that runs without the jail, whose own defaults do this inside it.
 *
 * @param {Record<string, string>} env - Its environment
 * @returns {Record<string, string>} The same with `REAL_OBJECTS` and
 * `DURABLE_WRITES`
 */
const daemonSettings = env => ({
  ...env,
  ...gitConfigEnv(
    [...REAL_OBJECTS, ...DURABLE_WRITES],
    Number(env.GIT_CONFIG_COUNT ?? 0)
  ),
});

/** Nothing was sent: Git does not trust who answered, or cannot read the
 * certificates it was told to trust. Curl says so with OpenSSL, GnuTLS and
 * Schannel in other words. */
const CERTIFICATE =
  /SSL certificate problem|certificate verif(?:y|ication) failed|server verification failed:|certificate subject name|self[- ]signed certificate|local issuer certificate|SSL peer certificate|schannel:[^\n]*certificate|trust anchors|error setting certificate (?:file|verify locations)/i;

/**
 * Remote diagnostics can contain arbitrary secrets, even outside headers.
 *
 * @param {string} diagnostic - Transient Git output
 * @param {string} own - What Git itself wrote, without the words of the host
 * @returns {string} Public reason
 */
const pushFailure = (diagnostic, own) => {
  if (/GH013/.test(diagnostic)) {
    return 'rejected (GH013)';
  }
  if (/hook declined/i.test(diagnostic)) {
    return 'hook declined';
  }
  if (/non-fast-forward|fetch first/i.test(diagnostic)) {
    return 'non-fast-forward';
  }
  if (CERTIFICATE.test(own)) {
    return 'certificate not trusted';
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
 * @returns {string}
 * A bounded, single-line explanation suitable for logs and job results.
 */
export const refusal = (stdout, stderr, password) => {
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
    return `${WORKFLOW_PERMISSION} ${cutText(detail, GIT_ERROR_MAX)}`;
  }
  // A ref the server refused is final. Otherwise the transport's own error
  // decides, since an HTTP error body is also printed as `remote:` lines.
  const refused = status && /^\[(?:remote )?rejected\]/.test(status);
  // A repository name can contain words such as "network".
  const errors = stderr.replaceAll(/'[^'\s]*[/:][^'\s]*'|\w+:\/\/\S+/g, '');
  // An error page can name a certificate too, such as one the client lacks.
  const own = refused ? '' : errors.replaceAll(/^remote:.*$/gm, '');
  const reason = pushFailure(refused ? detail : `${detail}\n${errors}`, own);
  return detail ? `${reason}: ${cutText(detail, GIT_ERROR_MAX)}` : reason;
};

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

/** Git also exits 1 for a file it cannot read, and then says so as an error. */
const ERRORS = /^(?:error|fatal):/m;

/** A grep with no matches exits 1. Inspection errors must still propagate.
 * @param {CommandResult} result - How Git ended
 * @param {GitOptions} options - Command options
 * @returns {boolean | undefined}
 * True for status 1 only when the caller permits no matches.
 */
const succeeded = ({ code, stderr }, options) =>
  code === 0 || (options.allowNoMatch && code === 1 && !ERRORS.test(stderr));

/** Reasons why git was not started. They are no answer of git. @type {WeakSet<object>} */
const notStarted = new WeakSet();

/** Failures of a git that was stopped before it could answer. @type {WeakSet<object>} */
const cutOff = new WeakSet();

/**
 * Tells a git that never started, took too long or was killed from one that
 * refused.
 *
 * @param {unknown} error - Why a command failed
 * @returns {boolean} Whether git gave no answer
 */
export const gaveNoAnswer = error =>
  notStarted.has(/** @type {Error} */ (error)) ||
  cutOff.has(/** @type {Error} */ (error));

/**
 * Puts a command into the jail if it needs to be.
 *
 * @param {string[]} args - git's arguments
 * @param {GitOptions} options - Working directory, environment and timeout
 * @returns {Promise<JailedCommand | null>}
 * The prepared command environment and its jail resources.
 */
const enter = async (args, options) => {
  try {
    const jail = await jailed(args, options);
    return jail;
  } catch (error) {
    notStarted.add(/** @type {Error} */ (error));
    throw error;
  }
};

/**
 * Starts git: in the jail where jobs have a user of their own and can write to
 * what it works on, else as it is. Every git of the daemon on a repository
 * that jobs can write starts here or in `readGit`, and gets `REAL_OBJECTS`.
 * What any of them writes reaches the disk (`DURABLE_WRITES`).
 *
 * @param {string[]} args - git's arguments
 * @param {GitOptions} options - Working directory, environment and timeout
 * @returns {Promise<CommandResult>} The exit code and output
 * @throws {JailError} When the jail does not work. Git never runs without it
 */
export const runGit = async (args, options) => {
  const { cwd, input, env, encoding } = options;
  const { timeoutMs = GIT_TIMEOUTS.default } = options;
  let jail;
  try {
    jail = await enter(args, options);
  } catch (error) {
    if (error instanceof NoRepositoryError) {
      // What git itself says without a repository.
      return { code: 128, stdout: '', stderr: `fatal: ${error.message}\n` };
    }
    throw error;
  }
  if (!jail) {
    return runCommand('git', args, {
      cwd,
      input,
      env: daemonSettings(env),
      encoding,
      timeoutMs,
    });
  }
  try {
    const result = await runCommand(jail.command, jail.args, {
      cwd: jail.cwd,
      env: jail.env,
      timeoutMs: jail.timeoutMs,
      input,
      encoding,
    });
    const answer = jail.read(result);
    if (!jail.finish) {
      return answer;
    }
    const finished = await jail.finish(answer);
    return finished;
  } finally {
    await jail.close();
  }
};

/**
 * Reads bytes from git, which `runGit`'s text would mangle.
 *
 * @param {string[]} args - git's arguments
 * @param {GitOptions & { maxBytes: number }} options - Working directory,
 * environment, timeout and the most to read
 * @returns {Promise<Buffer>} git's stdout
 */
export const readGit = async (args, options) => {
  const jail = await enter(args, options);
  const at = jail ?? {
    ...options,
    command: 'git',
    args,
    env: daemonSettings(options.env),
  };
  try {
    const { stdout } = await execFileAsync(at.command, at.args, {
      cwd: at.cwd,
      env: at.env,
      encoding: 'buffer',
      maxBuffer: options.maxBytes,
      timeout: at.timeoutMs ?? GIT_TIMEOUTS.default,
    });
    return stdout;
  } finally {
    await jail?.close();
  }
};

/**
 * What a failed git tells its caller. People read its first line and what
 * Vespiary knows about the failure. All it wrote stays on the error.
 *
 * @param {string[]} args - git's arguments
 * @param {GitOptions} options - Its environment
 * @param {CommandResult} result - How it ended
 * @returns {VespiaryError} The error to throw
 */
const failed = (args, options, result) => {
  const password = options.env[ASKPASS_PASSWORD_ENV];
  const diagnostic = commandFailure(result);
  if (args.includes('push') || args.includes('ls-remote')) {
    return new VespiaryError(
      'E_INTERNAL',
      `git transport failed: ${refusal(result.stdout, result.stderr || diagnostic, password)}`
    );
  }
  const command = args.find((arg, i) => arg !== '-c' && args[i - 1] !== '-c');
  // Vespiary's own notes come last: what is shown is chosen from all of it.
  const whole = scrubText(diagnostic, Infinity, password);
  return new GitFailure(
    `git ${command ?? ''} failed: ${shownGit(whole, command)}`,
    scrubText(diagnostic, GIT_ERROR_MAX, password)
  );
};

/**
 * Runs git with an argument array.
 *
 * @param {string[]} args - git's arguments
 * @param {GitOptions} options - Working directory, environment and timeout
 * @returns {Promise<string>} git's stdout
 * @throws {VespiaryError} E_INTERNAL with the first line of git's stderr on a
 * non-zero exit, and all of it as `said`
 */
export const git = async (args, options) => {
  // Those errors are read, so Git must not translate them.
  const read = options.allowNoMatch
    ? { ...options, env: { ...options.env, LC_ALL: 'C' } }
    : options;
  const result = await runGit(args, read);
  if (succeeded(result, options)) {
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

  const failure = failed(args, options, result);
  if (result.code === null) {
    cutOff.add(failure);
  }
  throw failure;
};

/**
 * Like `git`, but for probes such as `rev-parse --verify` where a failure is an
 * answer.
 *
 * @param {string[]} args - git's arguments
 * @param {GitOptions} options - Working directory, environment and timeout
 * @returns {Promise<string | null>} git's stdout, or null when it failed
 * @throws {VespiaryError} When git did not run, which is no answer
 */
export const gitTry = async (args, options) => {
  try {
    const out = await git(args, options);

    return out;
  } catch (error) {
    if (
      error instanceof JailError ||
      notStarted.has(/** @type {Error} */ (error))
    ) {
      throw error;
    }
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

/**
 * Names a commit by its id alone, never a branch or tag, where Git takes a new
 * branch's start or what to push.
 *
 * @param {string} id - The commit's id
 * @returns {string} What to hand to Git
 */
export const commitById = id => `${id}^{commit}`;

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
 * @returns {Promise<string | null>}
 * The outcome of creating or removing the recovery ref.
 */
export const recoveryRef = (options, id, commit, remove = false) => {
  // A checkout's own folder can name another repository: the job writes in it.
  const { GIT_COMMON_DIR: common } = options.env;
  return gitTry(
    [
      ...HARDENED_GIT,
      'update-ref',
      '--no-deref',
      ...(remove ? ['-d'] : []),
      recoveryName(id, commit),
      commit,
    ],
    common ? { ...options, env: { ...options.env, GIT_DIR: common } } : options
  );
};
