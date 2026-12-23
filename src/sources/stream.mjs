import { spawn } from 'node:child_process';
import { open } from 'node:fs/promises';

import { ownCommand } from '#core/umask.mjs';

/** @import { CommandResult } from '#core/types.d.ts' */
/** @import { StreamOptions } from './types.d.ts' */

const STDERR_MAX = 64 * 1024;

/**
 * Runs a command without a shell and writes its stdout, which may be binary
 * (a tar stream), to a file; stderr is kept for the error message. Never
 * throws for a failed command, like `runCommand`.
 *
 * @param {string} command - The executable
 * @param {string[]} args - Its arguments
 * @param {StreamOptions} options - Environment, working directory, timeout
 * and the file stdout goes to
 * @returns {Promise<CommandResult>} The exit code and stderr
 */
export const runToFile = async (command, args, options) => {
  const out = await open(options.outFile, 'wx', 0o600);
  /** @type {PromiseWithResolvers<CommandResult>} */
  const { promise, resolve } = Promise.withResolvers();
  let stderr = '';
  let timedOut = false;

  try {
    const child = spawn(...ownCommand(command, args), {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', out.fd, 'pipe'],
      windowsHide: true,
      signal: options.signal,
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, options.timeoutMs);

    child.stderr?.on('data', chunk => {
      stderr = `${stderr}${chunk}`.slice(-STDERR_MAX);
    });
    child.on('error', error => {
      clearTimeout(timer);
      resolve({ code: null, stdout: '', stderr, error: error.message });
    });
    child.on('close', code => {
      clearTimeout(timer);
      resolve(
        timedOut
          ? {
              code: null,
              stdout: '',
              stderr,
              error: `timed out after ${options.timeoutMs} ms`,
              errorCode: 'ETIMEDOUT',
            }
          : { code, stdout: '', stderr }
      );
    });

    const result = await promise;

    return result;
  } finally {
    await out.close();
  }
};
