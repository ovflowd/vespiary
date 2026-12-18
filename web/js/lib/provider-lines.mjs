/** @typedef {{type:'text'|'tool'|'notice',text?:string,name?:string,input?:unknown,message?:string}} Item */

/**
 * Reads Claude's ordered text, thinking and tool blocks.
 * @param {Record<string, any>} message - A stream-json message
 * @returns {any[]} Content blocks
 */
export const claudeBlocks = message =>
  Array.isArray(message?.content) ? message.content : [];

/**
 * Parses one line of a JSON event stream, skipping anything that is not a JSON
 * object (banners, progress output, arrays).
 *
 * @param {string} line - One line of the stream
 * @returns {Record<string, any> | null} The event, or null when the line holds
 * none
 */
export const parseJsonLine = line => {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) {
    return null;
  }

  try {
    const value = JSON.parse(trimmed);

    return value && typeof value === 'object' && !Array.isArray(value)
      ? value
      : null;
  } catch {
    return null;
  }
};

/**
 * A completed item, by its type.
 *
 * @param {Record<string, any>} item - The event's `item`
 * @returns {Item | null} The event, or null for item types Vespiary
 * ignores
 */
export const parseItem = item => {
  switch (item.type) {
    case 'agent_message':
      return {
        type: 'text',
        text: typeof item.text === 'string' ? item.text : '',
      };
    case 'command_execution':
      return {
        type: 'tool',
        name: 'shell',
        input: { command: item.command, exitCode: item.exit_code },
      };
    case 'file_change':
      return {
        type: 'tool',
        name: 'apply_patch',
        input: { changes: item.changes },
      };
    case 'mcp_tool_call':
      if (typeof item.server !== 'string' || typeof item.tool !== 'string') {
        return null;
      }
      return {
        type: 'tool',
        name: `${item.server}.${item.tool}`,
        input: item.arguments,
      };
    case 'web_search':
      return { type: 'tool', name: 'web_search', input: { query: item.query } };
    case 'error':
      return {
        type: 'notice',
        message: typeof item.message === 'string' ? item.message : 'error',
      };
    default:
      return null;
  }
};

/**
 * @param {Record<string,any>} result - Claude result event
 * @returns {boolean} Whether the run failed
 */
export const claudeFailed = result =>
  result.is_error === true ||
  (typeof result.subtype === 'string' && result.subtype !== 'success');
