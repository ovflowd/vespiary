import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createWriteStream } from 'node:fs';
import { userInfo } from 'node:os';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';

import {
  DEFAULT_COMMAND_TIMEOUT_MS,
  EXIT_CANNOT_START,
  EXIT_SIGNALED,
  MAX_COMMAND_OUTPUT_BYTES,
  PASSTHROUGH_ENV,
  REAL_COMMITS_ENV,
} from './constants.mjs';
import { conflict } from './errors.mjs';
import { execGroup, isLeadingGroups } from './process-group.mjs';
import { ownCommand, startError } from './umask.mjs';
import { redactUserinfo } from './url.mjs';

/** @import { ChildProcess, ExecFileException } from 'node:child_process' */
/** @import { CommandResult, RunOptions } from './types.d.ts' */

/** @typedef {ExecFileException} ExecFailure */

/**
 * Only expose known pipe errors, never the input or the stream's message.
 *
 * @param {NodeJS.ErrnoException} error - The failed write
 * @returns {string} A safe diagnostic code
 */
export const inputFailureCode = ({ code }) =>
  code === 'EPIPE' || code === 'ECONNRESET' ? code : 'EIO';

/**
 * Turns `execFile`'s outcome into a `CommandResult`.
 *
 * @param {ExecFailure | null} failure - The error `execFile` reported, if any
 * @param {{ stdout: string, stderr: string, timeoutMs: number }} output - The
 * collected output and the timeout that applied
 * @param {string | undefined} inputCode - Failure writing stdin, if any
 * @returns {CommandResult} The result
 */
const toResult = (failure, { stdout, stderr, timeoutMs }, inputCode) => {
  const out = { stdout, stderr: inputCode ? '' : stderr };

  if (failure?.killed) {
    return {
      code: null,
      ...out,
      error: `timed out after ${timeoutMs} ms`,
      errorCode: 'ETIMEDOUT',
    };
  }

  // A signal can leave code null and execFile's message full of echoed input.
  if (inputCode && typeof failure?.code !== 'string') {
    const signal = failure?.signal ? ` (${failure.signal})` : '';
    return {
      code: null,
      ...out,
      error: `input delivery failed: ${inputCode}${signal}`,
      errorCode: inputCode,
    };
  }

  if (!failure) {
    return { code: 0, ...out };
  }

  if (typeof failure.code === 'number') {
    return { code: failure.code, ...out };
  }

  const errorCode = String(failure.code ?? 'EUNKNOWN');
  const message = inputCode ? `command failed: ${errorCode}` : failure.message;
  return {
    code: null,
    ...out,
    error: failure.signal ? `terminated by ${failure.signal}` : message,
    errorCode,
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
 * are added per provider and account, never inherited. Git shows every child the
 * real commits.
 *
 * @param {NodeJS.ProcessEnv} env - The environment to filter
 * @returns {Record<string, string>} The variables a child may inherit
 */
export const minimalEnv = env => ({
  ...Object.fromEntries(Object.entries(env).filter(isPassedThrough)),
  ...REAL_COMMITS_ENV,
});

/**
 * The environment every npm runs in, whoever starts it.
 *
 * @template {NodeJS.ProcessEnv} T
 * @param {T} env - The environment npm would inherit
 * @returns {T & { NODE_DISABLE_COMPILE_CACHE: string }} The one it gets
 */
export const npmEnv = env => ({ ...env, NODE_DISABLE_COMPILE_CACHE: '1' });

/**
 * Runs a command without a shell and collects its output. Never throws. In the
 * daemon, its time limit and `signal` end all it started (`leadGroups`).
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

  /** @type {string | undefined} */
  let inputCode;
  const env = options.env ?? minimalEnv(process.env);
  const [file, argv] = ownCommand(command, args);
  const start = isLeadingGroups() ? execGroup : execFile;
  const child = start(
    file,
    argv,
    {
      // Node.js adds a variable of its own when it measures coverage.
      env: { ...env },
      cwd: options.cwd,
      timeout: timeoutMs,
      encoding: options.encoding ?? 'utf8',
      maxBuffer: MAX_COMMAND_OUTPUT_BYTES,
      windowsHide: true,
      signal: options.signal,
    },
    (error, stdout, stderr) => {
      const output = {
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? ''),
        timeoutMs,
      };
      const program = { command, env, cwd: options.cwd };
      const unstarted =
        argv === args ? null : startError(error, output.stderr, program);
      resolve(
        unstarted
          ? toResult(unstarted, { ...output, stderr: '' }, undefined)
          : toResult(error, output, inputCode)
      );
    }
  );
  if (options.input !== undefined) {
    child.stdin?.on('error', error => {
      inputCode = inputFailureCode(error);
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

const execFilePromise = promisify(execFile);

/**
 * `execFile` as a promise that rejects on a non-zero exit, for callers that
 * need its own options and errors rather than `runCommand`'s result.
 */
export const execFileAsync = /** @type {typeof execFilePromise} */ (
  (
    /** @type {string} */ command,
    /** @type {any} */ first,
    /** @type {any} */ second
  ) => {
    // The list of arguments can be left out, as in Node.js.
    const args = Array.isArray(first) ? first : [];
    const options = Array.isArray(first) ? second : (first ?? second);
    const [file, argv] = ownCommand(command, args);
    const running = execFilePromise(file, argv, options);
    if (argv === args) {
      return running;
    }
    const { env = process.env, cwd } = options ?? {};
    /**
     * Names a program that did not start as Node.js does.
     *
     * @returns {Promise<{ stdout: NonSharedBuffer; stderr: NonSharedBuffer; }>}
     * The captured output if settlement succeeds.
     */
    const settle = async () => {
      try {
        const output = await running;
        return output;
      } catch (error) {
        const failure = /** @type {ExecFailure} */ (error);
        const program = { command, env, cwd };
        throw startError(failure, String(failure.stderr), program) ?? failure;
      }
    };

    return Object.assign(settle(), { child: running.child });
  }
);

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

/** Stream binary stdout to a new private file with backpressure. The caller
 * owns the file and removes partial output on failure.
 * @param {string} command - Executable
 * @param {string[]} args - Arguments
 * @param {{cwd?:string,env:Record<string,string>,timeoutMs:number,input:string,path:string,maxBytes:number}} options - Invocation, input and bounded destination
 * @returns {Promise<boolean>} Whether the command and its input succeeded
 */
export async function streamCommand(command, args, options) {
  const child = spawn(...ownCommand(command, args), {
    cwd: options.cwd,
    env: options.env,
    timeout: options.timeoutMs,
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  });
  let failedInput = false;
  const status = exitStatus(child, () => {
    failedInput = true;
  });
  child.stdin.on('error', () => {
    failedInput = true;
  });
  child.stdin.end(options.input);
  let bytes = 0;
  try {
    await pipeline(
      child.stdout,
      async function* (source) {
        for await (const chunk of source) {
          bytes += chunk.length;
          if (bytes > options.maxBytes) {
            throw conflict('Command output exceeds the transfer limit');
          }
          yield chunk;
        }
      },
      createWriteStream(options.path, { flags: 'wx', mode: 0o600 })
    );
  } catch (error) {
    child.kill();
    await status;
    throw error;
  }
  const code = await status;
  return code === 0 && !failedInput;
}
