import { parseOpencodeLine } from '../opencode/parser.mjs';
import {
  messageUsageFields,
  parseJsonLine,
  runTotalUsage,
  usageEntry,
} from '../utils.mjs';
import { GROK_SUCCESS_STOP_REASONS } from './constants.mjs';

/** @import { ProviderEvent } from '../types.d.ts' */

/**
 * A stop reason in snake_case: older builds sent PascalCase names
 * (`EndTurn`), as an older guide that 1.0.112 still embeds shows, and
 * Vespiary turns Grok's auto-update off.
 *
 * @param {unknown} reason - The `end` event's `stopReason`
 * @returns {string} The reason, such as `end_turn`
 */
const snakeCase = reason =>
  String(reason)
    .replaceAll(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase();

/**
 * Whether a run's `end` reports a failure: a hook stopped it (`error`), or
 * its turn stopped for a reason `GROK_SUCCESS_STOP_REASONS` lacks. An `end`
 * without a reason (absent or null), from an older build, counts as a
 * success.
 *
 * @param {Record<string, any>} end - The end event
 * @returns {boolean} True when the run did not finish its turn
 */
const endFailed = end => {
  const reason = end.stopReason ?? null;

  return (
    Boolean(end.error) ||
    (reason !== null && !GROK_SUCCESS_STOP_REASONS.has(snakeCase(reason)))
  );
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
    ...(typeof end.error === 'string' && { message: end.error }),
    isError: endFailed(end),
    sessionId: end.sessionId,
  };
  const usage = runTotalUsage(end);
  if (usage) {
    event.usage = usage;
  }

  return event;
};

/**
 * A failed run's last event, with the spend it reports so a failed run still
 * counts what it used.
 *
 * @param {Record<string, any>} error - The error event
 * @returns {ProviderEvent} An error event
 */
const parseError = error => {
  /** @type {ProviderEvent} */
  const event = { type: 'error', message: String(error.message ?? 'error') };
  const usage = runTotalUsage(error);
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
 * @param {Record<string, any>} event - Grok tool update
 * @returns {ProviderEvent | null} A permanent failure only for policy denials
 */
const parseToolUpdate = event => {
  if (event.status === 'failed' && Array.isArray(event.content)) {
    for (const part of event.content) {
      const message = part?.content?.text;
      if (
        typeof message === 'string' &&
        /^(?:Tool `[^`]+` was not executed: )?Denied by permission policy:/i.test(
          message
        )
      ) {
        // A failed result survives the successful end_turn that follows.
        return {
          type: 'result',
          isError: true,
          message: `permission required: ${message}`,
        };
      }
    }
  }
  return null;
};

/**
 * Parses Grok `--output-format streaming-json`: text/thought chunks,
 * tool_call(_update), one `usage` line per model response, and a final `end`
 * with the run's totals and cost, or `error` when the run failed. On Grok's
 * daemon route a response sends a `usage` line with zero counts before its
 * tool calls and the turn one with its total at the end; summed by message
 * id they give the same totals, and the `end` replaces them anyway.
 *
 * @param {string} line - One line of the stream
 * @returns {ProviderEvent | null} The event, or null for lines Vespiary ignores
 */
const parseGrokCliLine = line => {
  const event = parseJsonLine(line);
  switch (event?.type) {
    case 'text':
      return typeof event.data === 'string'
        ? { type: 'text', text: event.data, chunk: true }
        : null;
    case 'thought':
      return typeof event.data === 'string'
        ? { type: 'thought', text: event.data }
        : null;
    case 'tool_call':
      return {
        type: 'tool',
        name: String(event.toolName ?? event.title ?? 'tool'),
        input: event.rawInput,
      };
    case 'tool_call_update':
      return parseToolUpdate(event);
    case 'usage':
      return parseUsage(event);
    case 'end':
      return parseEnd(event);
    case 'error':
      return parseError(event);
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

/**
 * A headless refusal can arrive only on stderr, even after a successful
 * end_turn. Ignore ordinary assistant text that might quote the diagnostic.
 *
 * @param {string} stderr - Grok's diagnostics
 * @param {string | null} error - Streaming error, if any
 * @param {string[]} [args] - OpenCode starts jobs with the run subcommand
 * @returns {string | null} Actionable configuration error
 */
export const grokConfigurationError = (stderr, error, args) => {
  if (args?.[0] === 'run') {
    return null;
  }
  const denial = /^[ \t]*(?:error: )?permission required\b[^\r\n]*/im.exec(
    `${stderr}\n${error ?? ''}`
  );
  return denial
    ? `Grok provider configuration: ${denial[0].trim()} — add an allow rule in Settings > Agents > Grok > Allowed commands`
    : null;
};
