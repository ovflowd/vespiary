import { CommanderError, InvalidArgumentError } from "commander";

import { invalid } from "../core/errors.js";
import { createClient, resolveTarget } from "./client.js";
import { createOutput, isInteractive } from "./io.js";
import { createPrompter } from "./prompts.js";

/** @import { Command } from 'commander' */
/** @import { Io, Output } from './io.js' */
/** @import { Client } from './client.js' */
/** @import { Prompter } from './prompts.js' */

/**
 * @typedef {object} CommandContext
 * @property {Io} io
 * @property {Output} out
 * @property {Record<string, any>} opts      the command's parsed options
 * @property {() => Promise<Client>} client  connects lazily (socket or --url)
 * @property {Prompter} prompt
 * @property {boolean} interactive
 * @property {(question: string) => Promise<void>} confirm   asks unless --yes; throws when declined or not a TTY
 */

/**
 * @typedef {(ctx: CommandContext, ...args: any[]) => Promise<void>} Handler
 */

/**
 * Options every command that talks to a daemon accepts.
 * @param {Command} command
 * @param {{ yes?: boolean }} [options]
 */
export function clientOptions(command, options = {}) {
  command
    .option("--json", "print stable JSON instead of text")
    .option("--url <url>", "remote daemon URL (env VESPIARY_URL); default: the local unix socket")
    .option("--token <token>", "API token for --url: -, @file or env:NAME (env VESPIARY_TOKEN)")
    .option("--socket <path>", "unix socket of the local daemon (env VESPIARY_SOCKET)")
    .option("--home <dir>", "data directory used to find the socket (env VESPIARY_HOME)");
  if (options.yes) command.option("-y, --yes", "do not ask for confirmation");
  return command;
}

/**
 * @param {Io} io
 * @param {Record<string, any>} opts
 * @returns {CommandContext}
 */
function createContext(io, opts) {
  const out = createOutput(io, { json: opts.json });
  const interactive = isInteractive(io);
  /** @type {Promise<Client> | undefined} */
  let client;
  const prompt = createPrompter(io);
  return {
    io,
    out,
    opts,
    interactive,
    prompt,
    client() {
      client ??= resolveTarget(opts, { io, out }).then(createClient);
      return client;
    },
    async confirm(question) {
      if (opts.yes) return;
      if (!interactive) throw new InvalidArgumentError(`${question} Pass --yes to confirm without a terminal.`);
      const ok = await prompt.confirm({ message: question, initialValue: false });
      if (!ok) throw new InvalidArgumentError("not confirmed");
    },
  };
}

/**
 * Registers `handler` as the command's action; it receives the context followed by the positional arguments.
 * @param {Io} io
 * @param {Command} command
 * @param {Handler} handler
 */
export function bind(io, command, handler) {
  command.action(async (...args) => {
    const self = /** @type {Command} */ (args.at(-1));
    const positional = args.slice(0, -2);
    try {
      await handler(createContext(io, self.opts()), ...positional);
    } catch (error) {
      // Argument parsers reused inside actions throw commander errors, which commander only prints during parsing.
      if (error instanceof CommanderError) throw invalid(error.message);
      throw error;
    }
  });
  return command;
}

/**
 * commander argParser for integers.
 * @param {{ min?: number, max?: number }} [range]
 */
export function intArg(range = {}) {
  /** @param {string} value */
  return (value) => {
    if (!/^-?\d+$/.test(value)) throw new InvalidArgumentError("must be an integer");
    const number = Number(value);
    if (range.min !== undefined && number < range.min) throw new InvalidArgumentError(`must be >= ${range.min}`);
    if (range.max !== undefined && number > range.max) throw new InvalidArgumentError(`must be <= ${range.max}`);
    return number;
  };
}

/**
 * commander argParser for repeatable options.
 * @param {string} value
 * @param {string[] | undefined} previous
 */
export function collect(value, previous) {
  return [...(previous ?? []), value];
}

/**
 * commander argParser for comma-separated lists (repeatable too).
 * @param {string} value
 * @param {string[] | undefined} previous
 */
export function list(value, previous) {
  return [
    ...(previous ?? []),
    ...value
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean),
  ];
}

/**
 * @param {readonly string[]} choices
 * @param {string} what
 */
export function choice(choices, what) {
  /** @param {string} value */
  return (value) => {
    if (!choices.includes(value)) throw new InvalidArgumentError(`${what} must be one of ${choices.join(", ")}`);
    return value;
  };
}

/**
 * Appends an Examples section to a command's help.
 * @param {Command} command
 * @param {string[]} lines
 */
export function examples(command, lines) {
  return command.addHelpText("after", `\nExamples:\n${lines.map((line) => `  $ ${line}`).join("\n")}\n`);
}

/**
 * A path segment for a REST route (ids, names and refs may contain anything).
 * @param {string} value
 */
export const enc = (value) => encodeURIComponent(value);
