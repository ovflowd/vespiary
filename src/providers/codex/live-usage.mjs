import { join } from 'node:path';

import { z } from 'zod';

import { readFrom } from '#core/file-follow.mjs';
import { lstatOrNull } from '#core/fs.mjs';

import { CODEX_WINDOW_SCAN } from '../constants.mjs';
import { newestWindows } from '../usage-windows.mjs';
import { parseJsonLine } from '../utils.mjs';
import { codexUsage } from './parser.mjs';
import { findCodexRollout } from './rollouts.mjs';
import { rolloutLineWindows } from './usage-windows.mjs';

/** @import { ObservedWindow, UsageEntry } from '../types.d.ts' */

const modelId = z.string().min(1).max(200);
const count = z.number().int().nonnegative();
const totals = z.object({
  input_tokens: count,
  cached_input_tokens: count.optional(),
  output_tokens: count,
  reasoning_output_tokens: count.optional(),
  cache_write_input_tokens: count.optional(),
});

/**
 * Follows one job's cumulative session counts. Keep the last reading across
 * incomplete writes and long stretches of tool output.
 *
 * @param {Record<string,string>} env - The wrapper environment
 * @returns {(thread: string | null, final?: boolean) => Promise<{usage: UsageEntry | null, windows: ObservedWindow[]} | null>} Latest totals and limits
 */
export const codexUsageReader = env => {
  /** @type {string | null} */
  let file = null;
  /** @type {UsageEntry | null} */
  let last = null;
  /** @type {string | null} */
  let model = null;

  /** @type {ObservedWindow[]} */
  let windows = [];
  let offset = 0;

  /**
   * Read usage from a complete event, ignoring unrelated tool output.
   *
   * @param {string} line - One session log line
   * @param {number} writtenAt - Rollout modification time
   */
  const observe = (line, writtenAt) => {
    windows = newestWindows(windows, rolloutLineWindows(line, writtenAt));
    if (!line.includes('"token_count"') && !line.includes('"turn_context"')) {
      return;
    }
    const event = parseJsonLine(line);
    if (event?.type === 'turn_context') {
      const parsed = modelId.safeParse(event.payload?.model);
      if (parsed.success) {
        model = parsed.data;
      }
    }
    if (event?.type === 'event_msg' && event.payload?.type === 'token_count') {
      const parsed = totals.safeParse(event.payload.info?.total_token_usage);
      if (parsed.success) {
        last = { ...codexUsage(parsed.data), model };
      }
    }
  };

  /**
   * Bound live polls. At exit drain only through the observed end, even
   * if another process keeps appending to the rollout.
   * @param {string} path - Matching rollout
   * @param {boolean} final - Whether the agent has exited
   */
  const readPages = async (path, final) => {
    const info = await lstatOrNull(path);
    const limit = final ? (info?.size ?? 0) : Infinity;
    if (limit < offset) {
      offset = 0;
    }
    const pages = final ? Infinity : 8;
    for (let page = 0; offset < limit && page < pages; page++) {
      const chunk = await readFrom(path, offset, {
        maxBytes: Math.min(CODEX_WINDOW_SCAN.bytes, limit - offset),
      });
      if (chunk.offset === offset || (final && chunk.offset < offset)) {
        break;
      }
      offset = chunk.offset;
      chunk.text
        .split('\n')
        .slice(0, -1)
        .forEach(line => observe(line, Math.trunc(info?.mtimeMs ?? 0)));
    }
  };

  return async (thread, final = false) => {
    // Review setup can redirect CODEX_HOME before the agent starts.
    const home = env.CODEX_HOME ?? (env.HOME ? join(env.HOME, '.codex') : null);
    if (!thread || !home) {
      return null;
    }
    if (!file) {
      file = await findCodexRollout(home, thread);
    }
    if (file) {
      await readPages(file, final);
    }
    return last || windows.length ? { usage: last, windows } : null;
  };
};
