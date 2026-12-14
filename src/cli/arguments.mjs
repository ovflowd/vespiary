import { InvalidArgumentError } from 'commander';

/** @import { Command } from 'commander' */

const INTEGER = /^-?\d+$/;

/**
 * A commander argParser for integers within a range.
 *
 * @param {{ min?: number, max?: number }} [range] - Inclusive bounds
 * @returns {(value: string) => number} The parser
 */
export const intArg =
  (range = {}) =>
  value => {
    if (!INTEGER.test(value)) {
      throw new InvalidArgumentError('must be an integer');
    }

    const number = Number(value);

    if (range.min !== undefined && number < range.min) {
      throw new InvalidArgumentError(`must be >= ${range.min}`);
    }

    if (range.max !== undefined && number > range.max) {
      throw new InvalidArgumentError(`must be <= ${range.max}`);
    }

    return number;
  };

/**
 * A commander argParser for repeatable options.
 *
 * @param {string} value - This occurrence's value
 * @param {string[] | undefined} previous - The values so far
 * @returns {string[]} Every value given
 */
export const collect = (value, previous) => [...(previous ?? []), value];

/**
 * A commander argParser for comma-separated lists, repeatable too.
 *
 * @param {string} value - This occurrence's value
 * @param {string[] | undefined} previous - The items so far
 * @returns {string[]} Every non-empty item given
 */
export const list = (value, previous) => [
  ...(previous ?? []),
  ...value
    .split(',')
    .map(item => item.trim())
    .filter(Boolean),
];

/**
 * A commander argParser that accepts one of a fixed set of values.
 *
 * @template {string} T
 * @param {readonly T[]} choices - The accepted values
 * @param {string} what - The name used in the error message
 * @returns {(value: string) => T} The parser
 */
export const choice = (choices, what) => value => {
  if (!(/** @type {readonly string[]} */ (choices).includes(value))) {
    throw new InvalidArgumentError(
      `${what} must be one of ${choices.join(', ')}`
    );
  }

  return /** @type {T} */ (value);
};

/**
 * A commander argParser for repeated `key=value` options.
 *
 * @param {string} value - This occurrence's value
 * @param {[string, string][] | undefined} previous - The pairs so far
 * @returns {[string, string][]} Every pair given
 */
export const keyValue = (value, previous) => {
  const eq = value.indexOf('=');

  if (eq < 1) {
    throw new InvalidArgumentError('expected key=value');
  }

  return [...(previous ?? []), [value.slice(0, eq), value.slice(eq + 1)]];
};

/**
 * Appends an Examples section to a command's help.
 *
 * @param {Command} command - The command
 * @param {string[]} lines - Example invocations
 * @returns {Command} The command
 */
export const examples = (command, lines) =>
  command.addHelpText(
    'after',
    `\nExamples:\n${lines.map(line => `  $ ${line}`).join('\n')}\n`
  );

/**
 * A path segment for a REST route: ids, names and refs may contain anything.
 *
 * @param {string} value - The id, name or ref
 * @returns {string} The encoded segment
 */
export const enc = value => encodeURIComponent(value);
