import { count, parseJsonLine, usageEntry } from '../utils.mjs';

/** @import { ProviderEvent } from '../types.d.ts' */

/**
 * A completed turn's usage. `input_tokens` includes the cached part, so the
 * uncached input is the difference.
 *
 * @param {Record<string, any>} usage - The turn's `usage`
 * @returns {ProviderEvent} A usage event
 */
const parseTurnUsage = usage => {
  const cached = count(usage.cached_input_tokens);

  return {
    type: 'usage',
    usage: {
      scope: 'partial',
      entries: [
        usageEntry({
          inputTokens: Math.max(0, count(usage.input_tokens) - cached),
          outputTokens: usage.output_tokens,
          cacheReadTokens: cached,
          cacheWriteTokens: usage.cache_write_input_tokens,
          reasoningTokens: usage.reasoning_output_tokens,
        }),
      ],
    },
  };
};

/**
 * A completed item, by its type.
 *
 * @param {Record<string, any>} item - The event's `item`
 * @returns {ProviderEvent | null} The event, or null for item types Vespiary
 * ignores
 */
const parseItem = item => {
  switch (item.type) {
    case 'agent_message':
      return { type: 'text', text: String(item.text ?? '') };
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
      return {
        type: 'tool',
        name: `${item.server}.${item.tool}`,
        input: item.arguments,
      };
    case 'web_search':
      return { type: 'tool', name: 'web_search', input: { query: item.query } };
    case 'error':
      return { type: 'notice', message: String(item.message ?? 'error') };
    default:
      return null;
  }
};

/**
 * Parses `codex exec --json` events (codex-rs/exec/src/exec_events.rs).
 * `reasoning_output_tokens` is part of `output_tokens`. Error items (warnings,
 * deprecations, model reroutes) and top-level `error` events (stream retries)
 * arrive while the turn keeps running; only `turn.failed` ends it.
 *
 * @param {string} line - One line of the stream
 * @returns {ProviderEvent | null} The event, or null for lines Vespiary ignores
 */
export const parseCodexLine = line => {
  const event = parseJsonLine(line);
  switch (event?.type) {
    case 'thread.started':
      return { type: 'session', sessionId: event.thread_id };
    case 'turn.completed':
      return parseTurnUsage(event.usage ?? {});
    case 'turn.failed':
      return {
        type: 'error',
        message: String(event.error?.message ?? 'turn failed'),
      };
    case 'error':
      return { type: 'notice', message: String(event.message ?? 'error') };
    case 'item.completed':
      return parseItem(event.item ?? {});
    default:
      return null;
  }
};
