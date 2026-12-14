import {
  confirm,
  intro,
  isCancel,
  log,
  multiselect,
  note,
  outro,
  password,
  select,
  text,
} from '@clack/prompts';

import { CANCELLED_EXIT_CODE } from './constants.mjs';

/** @import { Io, Prompter } from './types.d.ts' */

/**
 * Ends the command with a specific exit code and an optional message, without
 * a stack trace.
 */
export class CliExit extends Error {
  /**
   * An exit that ends the command with a code instead of an error message.
   *
   * @param {number} exitCode - The process exit code
   * @param {string} [message] - Printed as an error when not empty
   */
  constructor(exitCode, message = '') {
    super(message);
    this.name = 'CliExit';
    this.exitCode = exitCode;
  }
}

/**
 * The answer of a clack prompt, or a `CliExit` when it was cancelled.
 *
 * @template T
 * @param {T} value - The prompt's answer
 * @returns {Exclude<T, symbol>} The answer
 * @throws {CliExit} With code 130 when the user cancelled
 */
export const unwrapPrompt = value => {
  if (isCancel(value)) {
    throw new CliExit(CANCELLED_EXIT_CODE, 'cancelled');
  }

  return /** @type {Exclude<T, symbol>} */ (value);
};

/**
 * Binds @clack/prompts to the CLI's streams, turning cancellation (Ctrl-C)
 * into exit code 130.
 *
 * @param {Io} io - The invocation's I/O
 * @returns {Prompter} The prompts
 */
export const createPrompter = io => {
  const streams = { input: io.stdin, output: io.stdout };

  /**
   * Binds a clack question to the streams and unwraps its answer.
   *
   * @param {(options: any) => Promise<unknown>} prompt - A clack prompt
   * @returns {(options: object) => Promise<any>} The bound prompt
   */
  const ask = prompt => async options => {
    const answer = await prompt({ ...options, ...streams });

    return unwrapPrompt(answer);
  };

  return {
    /**
     * Opens a prompt session with a title.
     *
     * @param {string} title - The session title
     * @returns {void}
     */
    intro: title => intro(title, streams),
    /**
     * Closes the prompt session.
     *
     * @param {string} message - The closing message
     * @returns {void}
     */
    outro: message => outro(message, streams),
    /**
     * Shows a boxed note.
     *
     * @param {string} message - The note
     * @param {string} [title] - Its heading
     * @returns {void}
     */
    note: (message, title) => note(message, title, streams),
    /**
     * Logs a step of the session.
     *
     * @param {string} message - What happens
     * @returns {void}
     */
    info: message => log.info(message, streams),
    /**
     * Logs a warning in the session.
     *
     * @param {string} message - The warning
     * @returns {void}
     */
    warn: message => log.warn(message, streams),
    text: ask(text),
    password: ask(password),
    confirm: ask(confirm),
    select: ask(select),
    multiselect: ask(multiselect),
  };
};
