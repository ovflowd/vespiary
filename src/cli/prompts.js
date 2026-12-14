import { confirm, intro, isCancel, log, multiselect, note, outro, password, select, text } from "@clack/prompts";

/** @import { Io } from './io.js' */

/** Ends the command with a specific exit code and an optional message (no stack trace). */
export class CliExit extends Error {
  /**
   * @param {number} exitCode
   * @param {string} [message]
   */
  constructor(exitCode, message = "") {
    super(message);
    this.name = "CliExit";
    this.exitCode = exitCode;
  }
}

/**
 * @template T
 * @param {T} value
 * @returns {Exclude<T, symbol>}
 */
export function unwrapPrompt(value) {
  if (isCancel(value)) throw new CliExit(130, "cancelled");
  return /** @type {Exclude<T, symbol>} */ (value);
}

/**
 * @clack/prompts bound to the CLI's streams, with cancellation (Ctrl-C) turned into exit code 130.
 * @param {Io} io
 */
export function createPrompter(io) {
  const streams = { input: io.stdin, output: io.stdout };
  return {
    /** @param {string} title */
    intro: (title) => intro(title, streams),
    /** @param {string} message */
    outro: (message) => outro(message, streams),
    /** @param {string} message @param {string} [title] */
    note: (message, title) => note(message, title, streams),
    /** @param {string} message */
    info: (message) => log.info(message, streams),
    /** @param {string} message */
    warn: (message) => log.warn(message, streams),

    /**
     * @param {{ message: string, initialValue?: string, placeholder?: string,
     *   validate?: (value: string | undefined) => string | undefined }} options
     */
    async text(options) {
      const answer = await text({ ...options, ...streams });
      return unwrapPrompt(answer);
    },

    /** @param {{ message: string, validate?: (value: string | undefined) => string | undefined }} options */
    async password(options) {
      const answer = await password({ ...options, ...streams });
      return unwrapPrompt(answer);
    },

    /** @param {{ message: string, initialValue?: boolean }} options */
    async confirm(options) {
      const answer = await confirm({ ...options, ...streams });
      return unwrapPrompt(answer);
    },

    /**
     * @template {string} V
     * @param {{ message: string, options: { value: V, label?: string, hint?: string }[], initialValue?: V }} options
     * @returns {Promise<V>}
     */
    async select(options) {
      const answer = await select(/** @type {any} */ ({ ...options, ...streams }));
      return /** @type {V} */ (unwrapPrompt(answer));
    },

    /**
     * @template {string} V
     * @param {{ message: string, options: { value: V, label?: string, hint?: string }[], initialValues?: V[],
     *   required?: boolean }} options
     * @returns {Promise<V[]>}
     */
    async multiselect(options) {
      const answer = await multiselect(/** @type {any} */ ({ ...options, ...streams }));
      return /** @type {V[]} */ (unwrapPrompt(answer));
    },
  };
}

/** @typedef {ReturnType<typeof createPrompter>} Prompter */
