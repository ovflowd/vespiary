/**
 * The server's own reading of a gate question. Any agent can file one, with the
 * reason of its choice, and the reason picks the risk an approver is told.
 */

import { EDIT_TOOLS, MAX_APPROVAL_COMMAND, SHELL_TOOLS } from './constants.mjs';
import { classifyTool } from './gate-rules.mjs';

/**
 * The built-in rules alone. A path only the asking node protects, or a rule an
 * owner added, then counts as not confirmed, which is the stricter side.
 */
const BUILT_IN = Object.freeze({
  enabled: true,
  extraAsk: [],
  extraDeny: [],
  protectedPaths: [],
  protectedEditPaths: [],
});

/**
 * @param {string} tool - The tool the question names
 * @param {string} shown - The command as `displayCommand` wrote it
 * @returns {Record<string, string> | null} The tool's arguments as far as the
 * rules read them, or null for a tool the gate never asks about
 */
const inputOf = (tool, shown) => {
  if (SHELL_TOOLS.has(tool)) {
    return { command: shown.replaceAll(/ ?↵ ?/g, '\n') };
  }

  // The rules must read the path an approver reads.
  return EDIT_TOOLS.has(tool) && shown.startsWith(`${tool} `)
    ? { file_path: shown.slice(tool.length + 1) }
    : null;
};

/**
 * @param {Record<string, unknown>} detail - A gate question's `tool`,
 * `command` as shown and `why`
 * @returns {boolean} Whether the built-in rules ask about that command for
 * exactly the reasons given. A command longer than the gate ever sends is not
 * read: the rules take quadratic time on some
 */
export const confirmsReason = ({ tool, command, why }) => {
  if (
    typeof tool !== 'string' ||
    typeof command !== 'string' ||
    command.length > MAX_APPROVAL_COMMAND
  ) {
    return false;
  }
  const input = inputOf(tool, command);
  const verdict = input && classifyTool(tool, input, BUILT_IN);

  return verdict?.decision === 'ask' && verdict.why === why;
};
