import { cutText } from '#core/text.mjs';
import { visibleText } from '#web/lib/visible-text.mjs';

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
 * The command as an approver sees it: line breaks shown as ↵ (they separate
 * commands), other control characters and invisible ones as �, and runs of
 * blanks collapsed, so padding cannot push part of the command out of view.
 *
 * @param {string} command - The raw command
 * @returns {string} The displayed command
 */
export const displayCommand = command =>
  visibleText(command).replaceAll('\n', ' ↵ ').replaceAll(/\s+/g, ' ').trim();

/**
 * The approval summary's view of a long command: its start and how much the
 * detail holds besides.
 *
 * @param {string} command - The displayed command
 * @returns {string} The command, shortened when needed
 */
export const summarize = command =>
  cutText(command, SUMMARY_COMMAND, {
    where: 'the detail has the whole command',
  });
