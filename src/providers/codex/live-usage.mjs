import { join } from 'node:path';

import { z } from 'zod';

import { readFrom } from '#core/fs.mjs';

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
 * @returns {(thread: string | null) => Promise<UsageEntry | null>} Latest totals
 */
export const codexUsageReader = env => {
  const home = env.CODEX_HOME ?? (env.HOME ? join(env.HOME, '.codex') : null);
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

  return async thread => {
    if (!thread || !home) {
      return null;
    }
    if (!file) {
      file = await findCodexRollout(home, thread);
    }
    if (!file) {
      return null;
    }
    // Bound the work on a burst of tool output, resuming at the next tick.
    for (let page = 0; page < 8; page++) {
      const chunk = await readFrom(file, offset, {
        maxBytes: CODEX_WINDOW_SCAN.bytes,
      });
      if (chunk.offset === offset) {
        break;
      }
      offset = chunk.offset;
      chunk.text.split('\n').forEach(observe);
    }
    return last;
  };
};
