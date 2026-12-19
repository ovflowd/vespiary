import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { userInfo } from 'node:os';
import { promisify } from 'node:util';

import {
  DEFAULT_COMMAND_TIMEOUT_MS,
  EXIT_CANNOT_START,
  EXIT_SIGNALED,
  MAX_COMMAND_OUTPUT_BYTES,
  PASSTHROUGH_ENV,
} from './constants.mjs';
import { redactUserinfo } from './url.mjs';

/** @import { ChildProcess } from 'node:child_process' */
/** @import { CommandResult, RunOptions } from './types.d.ts' */

/** @typedef {NodeJS.ErrnoException & { code?: unknown, killed?: boolean }} ExecFailure */

/**
 * Turns `execFile`'s outcome into a `CommandResult`.
 *
 * @param {ExecFailure | null} failure - The error `execFile` reported, if any
 * @param {{ stdout: string, stderr: string, timeoutMs: number }} output - The
 * collected output and the timeout that applied
 * @returns {CommandResult} The result
 */
const toResult = (failure, { stdout, stderr, timeoutMs }) => {
  const out = { stdout, stderr };

  if (!failure) {
    return { code: 0, ...out };
  }

  if (failure.killed) {
    return {
      code: null,
      ...out,
      error: `timed out after ${timeoutMs} ms`,
      errorCode: 'ETIMEDOUT',
    };
  }

  if (typeof failure.code === 'number') {
    return { code: failure.code, ...out };
  }

  return {
    code: null,
    ...out,
    error: failure.message,
    errorCode: String(failure.code ?? 'EUNKNOWN'),
  };
};

/**
 * Whether a child process may inherit an environment variable.
 *
 * @param {[string, string | undefined]} entry - The variable's name and value
 * @returns {entry is [string, string]} True for a set, non-secret variable
 */
const isPassedThrough = entry => {
  const [name, value] = entry;

  return (
    value !== undefined && (PASSTHROUGH_ENV.has(name) || name.startsWith('LC_'))
  );
};

/**
 * The non-secret part of an environment: locale, paths, proxies. Credentials
 * are added per provider and account, never inherited.
 *
 * @param {NodeJS.ProcessEnv} env - The environment to filter
 * @returns {Record<string, string>} The variables a child may inherit
 */
export const minimalEnv = env =>
  Object.fromEntries(Object.entries(env).filter(isPassedThrough));

/**
 * Runs a command without a shell and collects its output. Never throws.
 *
 * @param {string} command - The executable
 * @param {string[]} args - Its arguments
 * @param {RunOptions} [options] - Environment, working directory, timeout and
 * what to write to its stdin
 * @returns {Promise<CommandResult>} The exit code and output
 */
export const runCommand = (command, args, options = {}) => {
  const timeoutMs = options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;

  /** @type {PromiseWithResolvers<CommandResult>} */
  const { promise, resolve } = Promise.withResolvers();

  /** @type {ExecFailure | undefined} */
  let inputError;
  const child = execFile(
    command,
    args,
    {
      env: options.env ?? minimalEnv(process.env),
      cwd: options.cwd,
      timeout: timeoutMs,
      maxBuffer: MAX_COMMAND_OUTPUT_BYTES,
      windowsHide: true,
      signal: options.signal,
    },
    (error, stdout, stderr) => {
      // Keep spawn and timeout diagnostics even if stdin also broke.
      const failure =
        error && (error.killed || typeof error.code !== 'number')
          ? error
          : (inputError ?? error);
      resolve(
        toResult(/** @type {ExecFailure | null} */ (failure), {
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          timeoutMs,
        })
      );
    }
  );
  if (options.input !== undefined) {
    child.stdin?.on('error', error => {
      inputError = error;
    });
    child.stdin?.end(options.input);
  }

  return promise;
};

/**
 * Why a run did not succeed, for an error message: the reason it could not
 * start or finish, else its stderr, else its exit code.
 *
 * @param {CommandResult} result - The failed run
 * @returns {string} The reason
 */
export const commandFailure = result =>
  redactUserinfo(
    result.error ?? (result.stderr.trim() || `exit code ${result.code}`)
  );

/**
 * `execFile` as a promise that rejects on a non-zero exit, for callers that
 * need its own options and errors rather than `runCommand`'s result.
 */
export const execFileAsync = promisify(execFile);

/**
 * Waits for a child to end and gives its status as a shell would: its exit
 * code, `EXIT_SIGNALED` when a signal ended it, `EXIT_CANNOT_START` when it
 * never started.
 *
 * @param {ChildProcess} child - The child, just spawned
 * @param {(error: Error) => void} onStartError - Reports why it could not
 * start
 * @returns {Promise<number>} The exit status
 */
export const exitStatus = async (child, onStartError) => {
  try {
    const [code, signal] = await once(child, 'close');

    return code ?? (signal ? EXIT_SIGNALED : 1);
  } catch (error) {
    onStartError(/** @type {Error} */ (error));

    return EXIT_CANNOT_START;
  }
};

/**
 * The name of the user this process runs as.
 *
 * @returns {string | null} The name, or null where the system has none for
 * the uid
 */
export const currentUserName = () => {
  try {
    return userInfo().username;
  } catch {
    return null;
  }
};
