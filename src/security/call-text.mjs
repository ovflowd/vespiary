import { SHELL_TOOLS, SUMMARY_COMMAND } from './constants.mjs';

/** @import { ToolInput } from './types.d.ts' */

/**
 * What a tool call does, in one line: a shell tool's command, or the tool and
 * the path it names.
 *
 * @param {string} tool - The tool's name
 * @param {ToolInput} input - The tool's arguments
 * @returns {string} The description
 */
export const describeCall = (tool, input) => {
  if (SHELL_TOOLS.has(tool)) {
    return typeof input.command === 'string' ? input.command : '';
  }

  const path =
    input.file_path ?? input.notebook_path ?? input.path ?? input.pattern;

  return `${tool} ${typeof path === 'string' ? path : ''}`.trim();
};

/**
 * Replaces one character an approver must not see raw: tabs become spaces, and
 * control characters, invisible ones, such as those that reverse the text
 * after them, and blanks the shell takes for part of a word, �.
 *
 * @param {string} char - One character
 * @returns {string} What the approver sees
 */
const visibleChar = char => {
  if (char === '\t' || char === ' ') {
    return ' ';
  }

  // U+2800 is an empty Braille cell, which Unicode counts as a symbol.
  return /[\p{Cc}\p{Cf}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]/u.test(char)
    ? '\ufffd'
    : char;
};

/**
 * The command as an approver sees it: line breaks shown as ↵ (they separate
 * commands), other control characters and invisible ones as �, and runs of
 * blanks collapsed, so padding cannot push part of the command out of view.
 *
 * @param {string} command - The raw command
 * @returns {string} The displayed command
 */
export const displayCommand = command => {
  const lines = command.replaceAll(/\r?\n/g, ' ↵ ');
  const visible = [...lines].map(visibleChar).join('');

  return visible.replaceAll(/\s+/g, ' ').trim();
};

/**
 * The approval summary's view of a long command: its start and how much the
 * detail holds besides.
 *
 * @param {string} command - The displayed command
 * @returns {string} The command, shortened when needed
 */
export const summarize = command =>
  command.length > SUMMARY_COMMAND
    ? `${command.slice(0, SUMMARY_COMMAND)}… (+${command.length - SUMMARY_COMMAND} more characters in the detail)`
    : command;
