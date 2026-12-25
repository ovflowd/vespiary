import assert from 'node:assert/strict';
import {
  appendFile,
  mkdir,
  mkdtempDisposable,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

import { codexUsageReader } from '../live-usage.mjs';
import { parseCodexLine } from '../parser.mjs';

/**
 * Session and turn forms of the same provider counts.
 *
 * @param {number} output - Cumulative output
 * @returns {string} A rollout event
 */
const tokenCount = output =>
  JSON.stringify({
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: {
          input_tokens: 1000,
          cached_input_tokens: 600,
          output_tokens: output,
          reasoning_output_tokens: 20,
        },
        last_token_usage: { input_tokens: 1, output_tokens: 1 },
      },
    },
  });

it('follows only the matching rollout across partial writes and repeated cumulative totals', async () => {
  await using home = await mkdtempDisposable(join(tmpdir(), 'codex-live-'));
  const day = join(home.path, 'sessions', '2026', '12', '17');
  await mkdir(day, { recursive: true });
  const read = codexUsageReader({ CODEX_HOME: home.path });
  const unrelated = join(
    day,
    'rollout-2026-12-17T11-00-00-another-thread.jsonl'
  );
  await writeFile(unrelated, `${tokenCount(900)}\n`);
  const missing = await read('thread');
  assert.equal(missing, null);
  const path = join(day, 'rollout-2026-12-17T10-00-00-thread.jsonl');
  await writeFile(
    path,
    `{"type":"turn_context","payload":{"model":"gpt-5.4"}}\n${tokenCount(50)}\n${tokenCount(60).slice(0, 40)}`
  );
  const live = await read('thread');
  assert.equal(live?.usage?.outputTokens, 50);
  await appendFile(
    path,
    `${tokenCount(60).slice(40)}\n${tokenCount(60)}\n{"type":"event_msg","payload":{"type":"token_count","info":null}}\n`
  );
  const timestamp = '2026-12-17T10:05:00.000Z';
  await appendFile(
    path,
    `${JSON.stringify({
      timestamp,
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: null,
        rate_limits: { secondary: { used_percent: 42, window_minutes: 10080 } },
      },
    })}\n`
  );
  const last = await read('thread');
  const final = parseCodexLine(
    '{"type":"turn.completed","usage":{"input_tokens":1000,"cached_input_tokens":600,"output_tokens":60,"reasoning_output_tokens":20}}'
  );
  assert.equal(last?.windows[0]?.usedPercent, 42);
  assert.equal(last?.windows[0]?.observedAt, Date.parse(timestamp));
  assert.deepEqual(last?.usage, {
    ...final?.usage?.entries[0],
    model: 'gpt-5.4',
  });
});
