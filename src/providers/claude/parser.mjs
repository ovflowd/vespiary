import { claudeRateLimitWindow } from '../usage-windows.mjs';
import {
  messageUsageFields,
  modelUsageEntries,
  money,
  parseJsonLine,
  usageEntry,
} from '../utils.mjs';

/** @import { ProviderEvent, UsageReport } from '../types.d.ts' */

/**
 * An assistant message: its text, or its first tool call when it has no text,
 * with the message's usage keyed by message id.
 *
 * @param {Record<string, any>} message - The event's `message`
 * @returns {ProviderEvent} A text or tool event
 */
const parseAssistant = message => {
  /** @type {any[]} */
  const blocks = Array.isArray(message.content) ? message.content : [];
  const text = blocks
    .filter(block => block?.type === 'text')
    .map(block => String(block.text ?? ''))
    .join('');
  const tool = blocks.find(block => block?.type === 'tool_use');
  /** @type {ProviderEvent} */
  const event =
    text || !tool
      ? { type: 'text', text }
      : { type: 'tool', name: tool.name, input: tool.input };
  if (message.usage) {
    event.usage = {
      scope: 'partial',
      id: message.id,
      entries: [
        usageEntry({
          model: message.model ?? null,
          ...messageUsageFields(message.usage),
        }),
      ],
    };
  }

  return event;
};

/**
 * The whole session's usage from a result: per model when it has
 * `modelUsage`, else one entry from its `usage` and total cost.
 *
 * @param {Record<string, any>} result - The result event
 * @returns {UsageReport | undefined} The total report, if the result has usage
 */
const resultUsage = result => {
  const perModel = modelUsageEntries(result.modelUsage);
  if (perModel) {
    return { scope: 'total', entries: perModel };
  }

  if (!result.usage) {
    return undefined;
  }

  return {
    scope: 'total',
    entries: [
      {
        ...usageEntry(messageUsageFields(result.usage)),
        costUsd: money(result.total_cost_usd),
      },
    ],
  };
};

/**
 * The final result of a run.
 *
 * @param {Record<string, any>} result - The result event
 * @returns {ProviderEvent} A result event, with the session's usage when known
 */
const parseResult = result => {
  /** @type {ProviderEvent} */
  const event = {
    type: 'result',
    text: typeof result.result === 'string' ? result.result : '',
    isError:
      result.is_error === true ||
      (typeof result.subtype === 'string' && result.subtype !== 'success'),
    sessionId: result.session_id,
  };
  const usage = resultUsage(result);
  if (usage) {
    event.usage = usage;
  }

  return event;
};

/**
 * The usage window a `rate_limit_event` reports.
 *
 * @param {unknown} info - The event's `rate_limit_info`
 * @returns {ProviderEvent | null} A limits event, or null when it names no
 * window Vespiary tracks
 */
const parseRateLimit = info => {
  const window =
    info && typeof info === 'object' ? claudeRateLimitWindow(info) : null;

  return window ? { type: 'limits', windows: [window] } : null;
};

/**
 * Parses `claude -p --output-format stream-json` events. The result's
 * `modelUsage` and `total_cost_usd` cover the whole session: a run that
 * resumed one also carries the spend restored from its earlier runs. A
 * `rate_limit_event` reports one usage window of a subscription login.
 *
 * @param {string} line - One line of the stream
 * @returns {ProviderEvent | null} The event, or null for lines Vespiary ignores
 */
export const parseClaudeLine = line => {
  const event = parseJsonLine(line);
  if (event?.type === 'system' && event.subtype === 'init') {
    return { type: 'session', sessionId: event.session_id, model: event.model };
  }

  if (event?.type === 'assistant' && event.message) {
    return parseAssistant(event.message);
  }

  if (event?.type === 'result') {
    return parseResult(event);
  }

  if (event?.type === 'rate_limit_event') {
    return parseRateLimit(event.rate_limit_info);
  }

  if (event?.type === 'error') {
    return {
      type: 'error',
      message: String(event.message ?? event.error ?? 'error'),
    };
  }

  return null;
};
