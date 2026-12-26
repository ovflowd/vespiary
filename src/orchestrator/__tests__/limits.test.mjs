import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';

import { createClaudeAdapter } from '#providers/claude/index.mjs';
import { createCodexAdapter } from '#providers/codex/index.mjs';

import { classifyPane } from '../pane-input.mjs';

/** @import { PaneView } from '../types.d.ts' */

const NOW = Date.UTC(2026, 11, 17, 10, 0);
const CLAUDE = createClaudeAdapter().paneHints;
const CODEX = createCodexAdapter().paneHints;

/**
 * A pane snapshot from the fixtures.
 * @param {string} name
 * @returns {Promise<string>}
 */
const pane = name =>
  readFile(new URL(`fixtures/panes/${name}.txt`, import.meta.url), 'utf8');

/**
 * A fixture pane as Claude Code's hints read it.
 * @param {string} name
 * @returns {Promise<PaneView>}
 */
const classify = async name => {
  const text = await pane(name);
  return classifyPane(text, CLAUDE, NOW);
};

describe('usage-limit notices in the pane', () => {
  it('reads a notice that is the reply to the newest prompt', async () => {
    const view = await classify('claude-limit-newest');
    assert.deepEqual(view.limited, {
      text: "You've hit your weekly limit · resets Dec 19, 12am (UTC) /usage-credits to finish what you're working on.",
      resetsAt: Date.UTC(2026, 11, 19),
    });
    assert.equal(view.busy, false);
    assert.equal(view.ready, true);
  });

  it('ignores a notice a newer prompt got a reply after', async () => {
    const view = await classify('claude-limit-then-reply');
    assert.equal(view.limited, null);
  });

  it('ignores a human message that quotes the words', async () => {
    const view = await classify('claude-human-quote');
    assert.equal(view.limited, null);
  });

  it('reads a 5-hour limit with a time-only reset', async () => {
    const view = await classify('claude-five-hour');
    assert.equal(view.limited?.resetsAt, Date.UTC(2026, 11, 17, 15, 0));
    assert.match(view.limited?.text ?? '', /^5-hour limit reached/);
  });

  it('ignores a notice the agent went on past in the same reply', async () => {
    const text = [
      '> check the queue',
      "  ⎿  You've hit your weekly limit · resets Dec 19, 12am (UTC)",
      '⏺ Extra usage kicked in; the queue is empty.',
      '❯ ',
    ].join('\n');
    assert.equal(classifyPane(text, CLAUDE, NOW).limited, null);
  });

  it('does not take text in the input box for the newest prompt', async () => {
    const original = await pane('claude-limit-newest');
    const text = original.replace(/^❯ $/m, '❯ did we hit the limit?');
    assert.notEqual(classifyPane(text, CLAUDE, NOW).limited, null);
  });

  it("reads Codex's usage-limit error and its relative reset", () => {
    const text = [
      '› fix the lint errors',
      '',
      "■ You've hit your usage limit. Upgrade to Pro or try again in 3 hours 20 minutes.",
      '',
      '› \x1b[2mAsk Codex to do anything\x1b[0m',
      '  ⏎ send   ⇧⏎ newline   ⌃T transcript   ⌃C quit',
      '  100% context left',
    ].join('\n');
    const view = classifyPane(text, CODEX, NOW);
    assert.equal(view.limited?.resetsAt, NOW + 200 * 60_000);
  });

  it('reads the date and year Codex gives a later reset', () => {
    const text = [
      '› fix the lint errors',
      '',
      "■ You've hit your usage limit. Upgrade to Pro or try again at Dec 24th, 2026",
      '9:15 AM.',
      '',
      '› \x1b[2mAsk Codex to do anything\x1b[0m',
      '  ⏎ send   ⇧⏎ newline   ⌃T transcript   ⌃C quit',
      '  100% context left',
    ].join('\n');
    const view = classifyPane(text, CODEX, NOW);
    assert.equal(
      view.limited?.resetsAt,
      new Date(2026, 11, 24, 9, 15).getTime()
    );
  });

  it('reads nothing for a provider without limit hints', () => {
    const hints = { ...CLAUDE, limited: [] };
    assert.equal(
      classifyPane("  ⎿  You've hit your weekly limit", hints, NOW).limited,
      null
    );
  });
});
