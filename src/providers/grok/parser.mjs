import { parseOpencodeLine } from '../opencode/parser.mjs';
import {
  messageUsageFields,
  modelUsageEntries,
  money,
  parseJsonLine,
  usageEntry,
} from '../utils.mjs';

/** @import { ProviderEvent, UsageReport } from '../types.d.ts' */

/**
 * The run's totals from an `end` event: per model when it has `modelUsage`,
 * else one entry from its `usage` and total cost.
 *
 * @param {Record<string, any>} end - The end event
 * @returns {UsageReport | undefined} The total report, if the event has usage
 */
const endUsage = end => {
  const perModel = modelUsageEntries(end.modelUsage);
  if (perModel) {
    return { scope: 'total', entries: perModel };
  }

  if (!end.usage) {
    return undefined;
  }

  return {
    scope: 'total',
    entries: [
      usageEntry({
        ...messageUsageFields(end.usage),
        reasoningTokens: end.usage.reasoning_tokens,
        costUsd: money(end.total_cost_usd),
      }),
    ],
  };
};

/**
 * The final event of a run.
 *
 * @param {Record<string, any>} end - The end event
 * @returns {ProviderEvent} A result event, with the run's totals when known
 */
const parseEnd = end => {
  /** @type {ProviderEvent} */
  const event = {
    type: 'result',
    isError: end.stopReason === 'refusal' || end.stopReason === 'cancelled',
    sessionId: end.sessionId,
  };
  const usage = endUsage(end);
  if (usage) {
    event.usage = usage;
  }

  return event;
};

/**
 * One model response's usage, with uncached `input_tokens`.
 *
 * @param {Record<string, any>} event - The usage event
 * @returns {ProviderEvent} A usage event keyed by message id
 */
const parseUsage = event => {
  const usage = event.usage ?? {};

  return {
    type: 'usage',
    usage: {
      scope: 'partial',
      id: event.messageId,
      entries: [
        usageEntry({
          ...messageUsageFields(usage),
          reasoningTokens: usage.reasoning_tokens,
        }),
      ],
    },
  };
};

/**
 * Parses Grok `--output-format streaming-json`: text/thought chunks,
 * tool_call(_update), one `usage` line per model response, and a final `end`
 * with the run's totals and cost.
 *
 * @param {string} line - One line of the stream
 * @returns {ProviderEvent | null} The event, or null for lines Vespiary ignores
 */
export const parseGrokCliLine = line => {
  const event = parseJsonLine(line);
  switch (event?.type) {
    case 'text':
      return typeof event.data === 'string'
        ? { type: 'text', text: event.data }
        : null;
    case 'tool_call':
      return {
        type: 'tool',
        name: String(event.toolName ?? event.title ?? 'tool'),
        input: event.rawInput,
      };
    case 'usage':
      return parseUsage(event);
    case 'end':
      return parseEnd(event);
    case 'error':
      return { type: 'error', message: String(event.message ?? 'error') };
    default:
      return null;
  }
};

/**
 * Parses lines from either backend: Grok Build's stream, or OpenCode's when
 * `via` resolved to opencode.
 *
 * @param {string} line - One line of the stream
 * @returns {ProviderEvent | null} The event, or null for lines Vespiary ignores
 */
export const parseGrokLine = line => {
  const event = parseJsonLine(line);
  if (!event) {
    return null;
  }

  const fromOpencode =
    event.part !== undefined ||
    event.type === 'step_start' ||
    event.type === 'step_finish';

  return fromOpencode ? parseOpencodeLine(line) : parseGrokCliLine(line);
};
