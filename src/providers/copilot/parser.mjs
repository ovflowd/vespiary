import { parseJsonLine } from '../utils.mjs';

/** @import { ProviderEvent } from '../types.d.ts' */

/**
 * Whether an event comes from a sub-agent: its text is not the run's reply.
 *
 * @param {Record<string, any>} event - The event
 * @returns {boolean} True for a sub-agent's event
 */
const fromSubagent = event =>
  Boolean(event.agentId || event.data?.parentToolCallId);

/**
 * The main agent's reply text or tool call.
 *
 * @param {Record<string, any>} event - An `assistant.message` or
 * `tool.execution_start` event
 * @returns {ProviderEvent | null} The event, or null for a sub-agent's or an
 * empty message
 */
const parseAgentEvent = event => {
  const { data } = event;
  if (fromSubagent(event)) {
    return null;
  }

  if (event.type === 'tool.execution_start') {
    return {
      type: 'tool',
      name: String(data.toolName ?? 'tool'),
      input: data.arguments,
    };
  }

  return data.content ? { type: 'text', text: String(data.content) } : null;
};

/**
 * Parses `copilot --output-format json`: the session's events (`type` and
 * `data`, as the Copilot SDK documents them) and a final `result` record with
 * the session and exit code. Token counts are not in the stream
 * (github/copilot-cli#4107), so a run reports no usage.
 *
 * @param {string} line - One line of the stream
 * @returns {ProviderEvent | null} The event, or null for lines Vespiary ignores
 */
export const parseCopilotLine = line => {
  const event = parseJsonLine(line);
  if (!event) {
    return null;
  }

  const data = event.data ?? {};
  switch (event.type) {
    case 'session.start':
      return data.sessionId
        ? { type: 'session', sessionId: String(data.sessionId) }
        : null;
    case 'assistant.message':
    case 'tool.execution_start':
      return parseAgentEvent({ ...event, data });
    case 'session.error':
      return { type: 'error', message: String(data.message ?? 'error') };
    case 'session.warning':
      return { type: 'notice', message: String(data.message ?? 'warning') };
    case 'result':
      return {
        type: 'result',
        isError: typeof event.exitCode === 'number' && event.exitCode !== 0,
        sessionId: event.sessionId,
      };
    default:
      return null;
  }
};
