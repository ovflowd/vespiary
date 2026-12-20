import { join } from 'node:path';

import { z } from 'zod';

import { lstatOrNull, readFrom } from '#core/fs.mjs';

import { CODEX_WINDOW_SCAN } from '../constants.mjs';
import { findCodexRollout } from '../usage-windows.mjs';
import { parseJsonLine } from '../utils.mjs';
import { codexUsage } from './parser.mjs';

/** @import { UsageEntry } from '../types.d.ts' */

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
 * @returns {(thread: string | null, final?: boolean) => Promise<UsageEntry | null>} Latest totals
 */
export const codexUsageReader = env => {
  /** @type {string | null} */
  let file = null;
  /** @type {UsageEntry | null} */
  let last = null;
  /** @type {string | null} */
  let model = null;

  let offset = 0;

  /**
   * Read usage from a complete event, ignoring unrelated tool output.
   *
   * @param {string} line - One session log line
   */
  const observe = line => {
    if (!line.includes('"token_count"') && !line.includes('"turn_context"')) {
      return;
    }
    const event = parseJsonLine(line);
    const payload = event?.payload;
    if (event?.type === 'turn_context') {
      const parsed = modelId.safeParse(payload?.model);
      if (parsed.success) {
        model = parsed.data;
      }
    }
    if (event?.type === 'event_msg' && payload?.type === 'token_count') {
      const parsed = totals.safeParse(payload.info?.total_token_usage);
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
    let limit = Infinity;
    if (final) {
      const info = await lstatOrNull(path);
      limit = info?.size ?? 0;
      if (limit < offset) {
        offset = 0;
      }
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
      chunk.text.split('\n').slice(0, -1).forEach(observe);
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
    if (!file) {
      return null;
    }
    await readPages(file, final);
    return last;
  };
};
