import { InvalidArgumentError } from 'commander';

import { NODE_CAPABILITIES } from '#config/constants.mjs';

/** @import { Command } from 'commander' */
/** @import { NodeCapability } from '#services/types.d.ts' */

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

    if (!Number.isSafeInteger(number)) {
      throw new InvalidArgumentError('must be a safe integer');
    }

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
 * A commander argParser for comma-separated node capabilities, repeatable.
 * `none` stands for the empty set, so a node can start with no capability.
 *
 * @param {string} value - This occurrence's value
 * @param {NodeCapability[] | undefined} previous - The capabilities so far
 * @returns {NodeCapability[]} Every capability given, without repeats
 */
export const capabilityList = (value, previous) => {
  const items = list(value, []);

  if (items.length === 1 && items[0] === 'none') {
    return [...(previous ?? [])];
  }

  const parse = choice(NODE_CAPABILITIES, 'capability');

  return [...new Set([...(previous ?? []), ...items.map(parse)])];
};

/**
 * A commander argParser that accepts one of a fixed set of values.
 *
 * @template {string} T
 * @param {readonly T[]} choices - The accepted values
 * @param {string} [what] - The name used in the error message
 * @returns {(value: string) => T} The parser
 */
export const choice = (choices, what) => value => {
  if (!(/** @type {readonly string[]} */ (choices).includes(value))) {
    throw new InvalidArgumentError(
      `${what === undefined ? '' : `${what} `}must be one of ${choices.join(', ')}`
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
