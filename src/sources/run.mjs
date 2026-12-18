import { VespiaryError } from '#core/errors.mjs';
import { commandFailure } from '#core/process.mjs';
import { scrubText } from '#core/scrub.mjs';

import { isHostKeyFailure } from './ssh.mjs';
import { watchPull } from './usage.mjs';

/** @import { CommandResult } from '#core/types.d.ts' */
/** @import { RemoteOp, RunToolOptions } from './types.d.ts' */

const ERROR_CHARS = 500;

/**
 * Runs one file-remote tool and throws a VespiaryError when it fails: a
 * changed host key is E_CONFLICT with `details.reason: 'host_key_changed'`,
 * anything else E_UNAVAILABLE with the tool's stderr. With `watch`, a
 * pull that passes its limits is killed and fails E_INVALID.
 *
 * @param {RemoteOp} op - The tools, the remote and the run files
 * @param {string[]} command - The executable and its leading arguments
 * @param {RunToolOptions} options - Arguments, environment, stdin, timeout,
 * and what the call was for
 * @returns {Promise<CommandResult>} The successful result
 */
export const runTool = async (op, command, options) => {
  const [bin = '', ...lead] = command;
  const argv = [...lead, ...options.args];
  const watch = options.watch
    ? watchPull(options.watch, options.watch.limits)
    : null;
  const signal = watch?.signal;
  let result;

  try {
    result = await (options.outFile
      ? op.tools.stream(bin, argv, {
          env: options.env,
          timeoutMs: options.timeoutMs,
          cwd: op.files.dir,
          outFile: options.outFile,
          signal,
        })
      : op.tools.run(bin, argv, {
          env: options.env,
          input: options.input,
          timeoutMs: options.timeoutMs,
          cwd: op.files.dir,
          signal,
        }));
  } catch (error) {
    throw new VespiaryError(
      'E_UNAVAILABLE',
      `${options.what} on ${op.remote.name} failed: ${scrubText(String(error), ERROR_CHARS, op.password)}`
    );
  } finally {
    watch?.stop();
  }

  watch?.check();

  const failed = options.failed?.(result) ?? result.code !== 0;

  if (!failed) {
    return result;
  }

  const reason = commandFailure(result);

  if (isHostKeyFailure(result.stderr)) {
    throw new VespiaryError(
      'E_CONFLICT',
      `the host key of ${op.remote.name} does not match its pin: re-pin it only if the server's key really changed`,
      { details: { reason: 'host_key_changed', remote: op.remote.id } }
    );
  }

  throw new VespiaryError(
    'E_UNAVAILABLE',
    `${options.what} on ${op.remote.name} failed: ${scrubText(reason, ERROR_CHARS, op.password)}`
  );
};
