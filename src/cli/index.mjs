import { Command, CommanderError } from 'commander';

import { isVespiaryError } from '#core/errors.mjs';
import { VERSION } from '#core/version.mjs';

import { registerCommands } from './commands/index.mjs';
import { escapeControls, escapeLines } from './format.mjs';
import { processIo } from './io.mjs';
import { createOutput } from './output.mjs';
import { CliExit } from './prompts.mjs';
import { guardRoot } from './root.mjs';

/** @import { Io, Output } from './types.d.ts' */

/**
 * The whole command tree, writing through `io` and throwing instead of
 * exiting.
 *
 * @param {Io} io - The process streams and environment
 * @returns {Command} The root command
 */
export const buildProgram = io => {
  const program = new Command();

  program
    .name('vespiary')
    .description('Self-hosted orchestrator for a swarm of coding agents')
    .version(VERSION, '-V, --version')
    .enablePositionalOptions()
    .showHelpAfterError('(add --help for usage)')
    .configureOutput({
      /**
       * Writes help and version text to stdout.
       *
       * @param {string} text - The text
       * @returns {void}
       */
      writeOut: text => {
        io.stdout.write(text);
      },
      /**
       * Writes usage errors to stderr.
       *
       * @param {string} text - The text
       * @returns {void}
       */
      writeErr: text => {
        io.stderr.write(escapeLines(text));
      },
    })
    .exitOverride();
  registerCommands(io, program);

  return program;
};

/**
 * Prints the details of an error that are not already in its message.
 * Errors built from zod issues carry them, prettified, in the message.
 *
 * @param {Io} io - The process streams
 * @param {unknown} error - The error
 * @param {string} message - Its printed message
 * @returns {void}
 */
const printDetails = (io, error, message) => {
  if (!isVespiaryError(error) || !Array.isArray(error.details)) {
    return;
  }

  for (const detail of error.details) {
    if (!detail?.message || message.includes(detail.message)) {
      continue;
    }

    const path = Array.isArray(detail.path) ? detail.path.join('.') : '';

    io.stderr.write(
      `  ${escapeControls(path ? `${path}: ${detail.message}` : String(detail.message))}\n`
    );
  }
};

/**
 * Prints a failed command's error: as `{ error }` JSON with `--json`, else
 * as text with its details.
 *
 * @param {{ io: Io, out: Output, json: boolean }} context - Where to print
 * @param {unknown} error - The error
 * @returns {void}
 */
const printError = ({ io, out, json }, error) => {
  const message = /** @type {Error} */ (error).message ?? String(error);

  if (!json) {
    out.error(message);
    printDetails(io, error, message);

    return;
  }

  const body = isVespiaryError(error)
    ? error.toJSON()
    : { code: 'E_INTERNAL', message };

  io.stderr.write(`${JSON.stringify({ error: body })}\n`);
};

/**
 * Runs one invocation and returns its exit code. Errors are printed (as
 * JSON with `--json`), never thrown.
 *
 * @param {string[]} args - The arguments after the program name
 * @param {Io} [io] - The process streams and environment
 * @returns {Promise<number>} The exit code
 */
export const main = async (args, io = processIo()) => {
  const program = buildProgram(io);
  // Until a command has parsed its options, a failure can only go by the
  // arguments.
  let json = args.includes('--json');
  let guarded = false;

  // Once: a command that runs another one of the program hands it its client.
  program.hook('preAction', async (_, command) => {
    // A handed-off command may be the first to parse `--json`.
    json = command.opts().json === true;

    if (!guarded) {
      guarded = true;
      await guardRoot(command, { args, io });
    }
  });

  try {
    await program.parseAsync(args, { from: 'user' });

    return 0;
  } catch (error) {
    if (error instanceof CommanderError) {
      return error.exitCode;
    }

    const out = createOutput(io, { json });

    if (error instanceof CliExit) {
      if (error.message) {
        out.error(error.message);
      }

      return error.exitCode;
    }

    printError({ io, out, json }, error);

    return 1;
  }
};

/**
 * The handler for errors on stdout and stderr. When the reader of the output
 * went away (`vespiary jobs ls | head`) the process ends quietly: nothing is
 * left to write to, and pending writes would fail too.
 *
 * @param {(code: number) => void} exit - Ends the process at once
 * @returns {(error: NodeJS.ErrnoException) => void} The `error` listener
 */
const createStreamErrorHandler = exit => {
  /**
   * Exits on EPIPE and rethrows anything else.
   *
   * @param {NodeJS.ErrnoException} error - The stream error
   * @returns {void}
   */
  const onStreamError = error => {
    if (error.code !== 'EPIPE') {
      throw error;
    }

    exit(0);
  };

  return onStreamError;
};

/**
 * The `bin/vespiary.mjs` entry point.
 *
 * @param {string[]} argv - The full `process.argv`
 * @param {{ exit: (code: number) => void }} options - How to end the process
 * at once (`process.exit`, which only the entry point may call)
 * @returns {Promise<void>}
 */
export const run = async (argv, { exit }) => {
  const onStreamError = createStreamErrorHandler(exit);

  for (const stream of [process.stdout, process.stderr]) {
    stream.on('error', onStreamError);
  }

  const code = await main(argv.slice(2), { ...processIo(), exit });

  if (code !== 0) {
    process.exitCode = code;
  }
};
