import { join } from 'node:path';

import { invalid } from './errors.mjs';

/** Arguments that every shell and systemd take literally, unquoted. */
const SAFE_WORD = /^[\w@%+=:,./-]+$/;

/**
 * This package's CLI entry point, which hooks, launchers and units run with
 * `process.execPath`.
 */
export const CLI_ENTRY = join(import.meta.dirname, '../../bin/vespiary.mjs');

/**
 * POSIX shell quoting, for command lines that a shell runs (Claude Code hook
 * commands, generated scripts).
 *
 * @param {string} value - The argument to quote
 * @returns {string} The argument, single-quoted unless it is a safe word
 */
export const shellQuote = value =>
  SAFE_WORD.test(value)
    ? value
    : `'${value.replaceAll("'", String.raw`'\''`)}'`;

/**
 * Joins arguments into one POSIX shell command line.
 *
 * @param {string[]} argv - The command and its arguments
 * @returns {string} The quoted command line
 */
export const shellJoin = argv => argv.map(shellQuote).join(' ');

/**
 * Refuses a value that would end the line of a unit file it is written to.
 *
 * @param {string} value - The value
 * @returns {string} The value, unchanged
 */
export const unitText = value => {
  if (/\p{Cc}/u.test(value)) {
    throw invalid(
      `${JSON.stringify(value)} holds a control character, which a systemd unit cannot take`
    );
  }

  return value;
};

/**
 * The escapes of systemd's command lines: `\`, `"`, `%` (specifiers) and `$`
 * (variable expansion).
 *
 * @param {string} value - The text
 * @returns {string} The escaped text
 */
export const systemdEscape = value =>
  value
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .replaceAll('%', '%%')
    .replaceAll('$', '$$$$');

/**
 * systemd command-line quoting: double quotes, with what systemd expands
 * escaped.
 *
 * @param {string} value - The argument to quote
 * @returns {string} The escaped argument, double-quoted unless it is a safe
 * word
 */
export const systemdQuote = value => {
  const escaped = systemdEscape(unitText(value));

  return SAFE_WORD.test(value) ? escaped : `"${escaped}"`;
};
