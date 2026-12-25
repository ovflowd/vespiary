import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createClaudeAdapter } from '../claude/index.mjs';
import { createCodexAdapter } from '../codex/index.mjs';
import { createUsageAccumulator, usageSince } from '../usage.mjs';
import { count, money } from '../utils.mjs';

/** @import { UsageEntry } from '../types.d.ts' */

describe('usage accumulator', () => {
  it('ignores boolean token counts and costs', () => {
    assert.deepEqual(
      [count(true), count(false), money(true), money(false)],
      [0, 0, null, null]
    );
  });

  it('keeps cost null when no report had one', () => {
    const usage = createUsageAccumulator();
    usage.add({
      scope: 'partial',
      entries: [
        {
          model: 'm',
          inputTokens: 1,
          outputTokens: 2,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          costUsd: null,
        },
      ],
    });
    assert.equal(usage.result()[0]?.costUsd, null);
    assert.equal(usage.empty, false);
  });
});

/**
 * @param {Partial<UsageEntry>} fields
 * @returns {UsageEntry}
 */
const entry = fields => ({
  model: 'claude-sonnet-5',
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0,
  costUsd: null,
  ...fields,
});

describe('usage of a resumed session', () => {
  it("counts only what the run added to the session's running total", () => {
    const first = [entry({ inputTokens: 10, outputTokens: 4, costUsd: 0.5 })];
    const second = [entry({ inputTokens: 25, outputTokens: 9, costUsd: 1.25 })];
    assert.deepEqual(usageSince([], first), first);
    assert.deepEqual(usageSince(first, second), [
      entry({ inputTokens: 15, outputTokens: 5, costUsd: 0.75 }),
    ]);
  });

  it('counts a model in full when its totals restarted, and skips a model with nothing new', () => {
    const before = [
      entry({ inputTokens: 40 }),
      entry({ model: 'claude-haiku-5', inputTokens: 3 }),
    ];
    const after = [
      entry({ inputTokens: 6 }),
      entry({ model: 'claude-haiku-5', inputTokens: 3 }),
    ];
    assert.deepEqual(usageSince(before, after), [entry({ inputTokens: 6 })]);
  });

  it("is flagged on the adapter whose results carry the session's earlier spend", () => {
    assert.equal(createClaudeAdapter().sessionUsage, true);
    assert.equal(createCodexAdapter().sessionUsage, undefined);
  });
});
