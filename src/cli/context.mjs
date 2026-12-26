import { resolve } from 'node:path';

import { CommanderError, InvalidArgumentError } from 'commander';

import { invalid } from '#core/errors.mjs';

import { createClient } from './client.mjs';
import { escapeControls } from './format.mjs';
import { isInteractive } from './io.mjs';
import { createOutput } from './output.mjs';
import { createPrompter } from './prompts.mjs';
import { resolveTarget } from './target.mjs';

/** @import { Command } from 'commander' */
/** @import { Client, CommandContext, Handler, Io } from './types.d.ts' */

/**
 * Adds the options for selecting a local daemon.
 *
 * @param {Command} command - The command
 */
export const localTargetOptions = command => {
  command
    .option(
      '--socket <path>',
      'unix socket of the local daemon (env VESPIARY_SOCKET)'
    )
    .option(
      '--home <dir>',
      'data directory used to find the socket (env VESPIARY_HOME)'
    );
};

/**
 * Adds the options every command that talks to a daemon accepts.
 *
 * @param {Command} command - The command
 * @param {{ yes?: boolean }} [options] - Whether it also takes `--yes`
 * @returns {Command} The command
 */
export const clientOptions = (command, options = {}) => {
  command
    .option('--json', 'print stable JSON instead of text')
    .option(
      '--url <url>',
      'remote daemon URL (env VESPIARY_URL); default: the local unix socket'
    )
    .option(
      '--token <token>',
      'API token for --url: -, @file or env:NAME (env VESPIARY_TOKEN)'
    );
  localTargetOptions(command);

  if (options.yes) {
    command.option('-y, --yes', 'do not ask for confirmation');
  }

  return command;
};

/**
 * The client an umbrella command hands to the command it runs, by the
 * invocation's I/O: that command then reaches the same daemon without reading
 * `--token` a second time, which `--token -` could not (stdin is spent).
 *
 * @type {WeakMap<Io, Promise<Client>>}
 */
const handedOff = new WeakMap();

/**
 * Runs another command of the program with this command's daemon client, as
 * `integrations login` runs `accounts login`.
 *
 * @param {CommandContext} ctx - The command handing off
 * @param {Command} program - The root command
 * @param {string[]} argv - The command to run, without daemon options
 * @returns {Promise<void>}
 */
export const handOff = async (ctx, program, argv) => {
  handedOff.set(ctx.io, ctx.client());

  try {
    await program.parseAsync(argv, { from: 'user' });
  } finally {
    handedOff.delete(ctx.io);
  }
};

/**
 * Builds what a command handler works with.
 *
 * @param {Io} io - The invocation's I/O
 * @param {Record<string, any>} opts - The command's parsed options
 * @returns {CommandContext} The context
 */
const createContext = (io, opts) => {
  const out = createOutput(io, { json: opts.json });
  const interactive = isInteractive(io);
  const prompt = createPrompter(io);
  /** @type {Promise<Client> | undefined} */
  let client = handedOff.get(io);

  handedOff.delete(io);

  /**
   * Resolves the daemon and creates its client.
   *
   * @returns {Promise<Client>} The client
   */
  const connect = async () => {
    const target = await resolveTarget(opts, { io, out });

    return createClient(target);
  };

  return {
    io,
    out,
    opts,
    interactive,
    prompt,
    /**
     * Connects on first use, once per command.
     *
     * @returns {Promise<Client>} The client
     */
    client() {
      client ??= connect();

      return client;
    },
    /**
     * Asks for confirmation unless `--yes`.
     *
     * @param {string} question - What to confirm
     * @returns {Promise<void>}
     */
    async confirm(question) {
      if (opts.yes) {
        return;
      }

      if (!interactive) {
        throw new InvalidArgumentError(
          `${question} Pass --yes to confirm without a terminal.`
        );
      }

      const ok = await prompt.confirm({
        message: escapeControls(question),
        initialValue: false,
      });

      if (!ok) {
        throw new InvalidArgumentError('not confirmed');
      }
    },
  };
};

/**
 * Registers `handler` as the command's action; it receives the context
 * followed by the positional arguments.
 *
 * @param {Io} io - The invocation's I/O
 * @param {Command} command - The command
 * @param {Handler} handler - What the command does
 * @returns {Command} The command
 */
export const bind = (io, command, handler) =>
  command.action(async (...args) => {
    const self = /** @type {Command} */ (args.at(-1));
    const positional = args.slice(0, -2);

    try {
      await handler(createContext(io, self.opts()), ...positional);
    } catch (error) {
      // Argument parsers reused inside actions throw commander errors, which
      // commander only prints during parsing.
      if (error instanceof CommanderError) {
        throw invalid(error.message, undefined, error);
      }

      throw error;
    }
  });

/**
 * A path option resolved against the working directory.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} name - The option's key in `ctx.opts`
 * @returns {string | undefined} The absolute path, or undefined when not given
 */
export const optionPath = ({ io, opts }, name) =>
  opts[name] ? resolve(io.cwd, opts[name]) : undefined;
