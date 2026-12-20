import { count, parseJsonLine, usageEntry } from '../utils.mjs';

/** @import { ProviderEvent } from '../types.d.ts' */

/**
 * One model step's tokens and cost. `tokens.input` excludes cache reads, and
 * `tokens.output` excludes `tokens.reasoning`, which Vespiary counts as part
 * of the output.
 *
 * @param {Record<string, any>} part - The step_finish event's `part`
 * @returns {ProviderEvent} A usage event keyed by message id
 */
const parseStepUsage = part => {
  const tokens = part.tokens ?? {};

  return {
    type: 'usage',
    turnCompleted: part.reason === 'stop',
    usage: {
      scope: 'partial',
      id: part.messageID ?? part.id,
      entries: [
        usageEntry({
          inputTokens: tokens.input,
          outputTokens: count(tokens.output) + count(tokens.reasoning),
          reasoningTokens: tokens.reasoning,
          cacheReadTokens: tokens.cache?.read,
          cacheWriteTokens: tokens.cache?.write,
          costUsd: part.cost,
        }),
      ],
    },
  };
};

/**
 * The most specific message of an error event.
 *
 * @param {Record<string, any> | undefined} error - The event's `error`
 * @returns {string} The message
 */
const errorMessage = error =>
  String(error?.message ?? error?.data?.message ?? error?.name ?? 'error');

/**
 * Parses `opencode run --format json` events: step_start, text, reasoning,
 * tool_use, step_finish (tokens and cost of one model step), error.
 *
 * @param {string} line - One line of the stream
 * @returns {ProviderEvent | null} The event, or null for lines Vespiary ignores
 */
export const parseOpencodeLine = line => {
  const event = parseJsonLine(line);
  const part = event?.part ?? {};
  switch (event?.type) {
    case 'step_start':
      return { type: 'session', sessionId: event.sessionID };
    case 'text':
      return { type: 'text', text: String(part.text ?? '') };
    case 'tool_use':
      return {
        type: 'tool',
        name: String(part.tool ?? 'tool'),
        input: part.state?.input,
      };
    case 'step_finish':
      return parseStepUsage(part);
    case 'error':
      return { type: 'error', message: errorMessage(event.error) };
    default:
      return null;
  }
};
