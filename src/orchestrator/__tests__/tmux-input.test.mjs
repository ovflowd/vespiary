import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createClaudeAdapter } from '#providers/claude/index.mjs';
import { createCodexAdapter } from '#providers/codex/index.mjs';
import { waitUntil } from '#test/wait.mjs';

import { submittedLine } from '../composer.mjs';
import { PANE_LINES } from '../constants.mjs';
import { HEARTBEAT_TEXT } from '../messages.mjs';
import {
  emptyPrompt,
  inputReader,
  promptInput,
  typedLine,
} from '../pane-input.mjs';
import { createTmux } from '../tmux/client.mjs';
import { requestKey } from '../wake.mjs';
import {
  claude,
  decide,
  enters,
  useDeliveryHarness,
} from './delivery-fixture.mjs';
/** @import { Harness } from './delivery-fixture.mjs' */
import { tickThenAdvance, advanceThenTick } from './delivery-helpers.mjs';
import { createFakeTmux } from './fixtures/fakes.mjs';
import { paneFixture as fixture } from './fixtures/pane-fixture.mjs';

for (const [label, text, echo] of [
  [
    'literal footer',
    'first line\n? for shortcuts',
    'first line\n? for shortcuts',
  ],
  [
    'wrapped quote',
    'first line wraps\n> a quote',
    'first line\n  wraps\n> a quote',
  ],
]) {
  it(`matches complete multiline receipts (${label})`, () => {
    const hints = createClaudeAdapter().paneHints;
    const after = `❯ ${echo}\n\n⏺ Done\n\n${claude.slice(claude.indexOf('──'))}`;
    assert.ok(submittedLine(claude, after, text, hints));
    assert.ok(!submittedLine(after, after, text, hints));
    assert.ok(
      !submittedLine(claude, after.replace(echo, `${echo} edited`), text, hints)
    );
  });
}

for (const [offset, expected] of /** @type {const} */ ([
  [undefined, null],
  [1, 'auto'],
  [3, 'human\nextra\n› auto'],
])) {
  it(`checks row zero after Codex scrollback eviction (offset ${offset})`, async () => {
    const tmux = createFakeTmux();
    const hints = createCodexAdapter().paneHints;
    let capture = {
      text: 'header\n› human\nextra\n› \n\n? for shortcuts',
      cursorRow: 3,
      cursorColumn: 2,
      firstRow: offset === undefined ? undefined : 0,
    };
    tmux.captureWithCursor = async () => capture;
    const read = inputReader(tmux);
    const before = await read(hints);
    assert.ok(emptyPrompt(before, hints));
    capture = {
      text: '› human\nextra\n› auto\n\n? for shortcuts',
      cursorRow: 2,
      cursorColumn: 6,
      firstRow: offset,
    };
    const after = await read(hints);
    assert.equal(promptInput(after, hints), expected);
    assert.equal(typedLine(after, 'auto', hints), expected === 'auto');
  });
}

for (const { dropped, mode } of [
  { dropped: 0, mode: 'batched rollover' },
  { dropped: 1, mode: 'numbered' },
  { dropped: 3, mode: 'numbered' },
  ...[0, 1, 3].flatMap(count =>
    ['missing metadata', 'disabled history', 'positioned', 'pasted marker'].map(
      kind => ({
        dropped: count,
        mode: kind,
      })
    )
  ),
]) {
  it(`tracks a wrapped Codex heartbeat after scrolling ${dropped} rows (${mode})`, async () => {
    const tmux = createFakeTmux();
    tmux.state.alive = true;
    let offset = 0;
    const rollover = mode === 'batched rollover';
    if (mode === 'disabled history' || rollover) {
      const metadata = rollover ? '49 50' : '0 0';
      tmux.captureWithCursor = createTmux({
        run: async () => `20 6 9 ${metadata}\n${tmux.state.pane}\n`,
      }).captureWithCursor;
    } else if (mode === 'positioned' || mode === 'pasted marker') {
      tmux.captureWithCursor = createTmux({
        run: async () =>
          `20 0 3 ${PANE_LINES + offset} 2000\n${tmux.state.pane}\n`,
      }).captureWithCursor;
    }
    const read = inputReader(tmux);
    const hints = createCodexAdapter().paneHints;
    const history = Array.from({ length: 52 }, (_, index) => String(index));
    const idle = fixture('codex-idle-composer').trimEnd().split('\n');
    let prefix = [...history.slice(0, dropped), ''];
    if (rollover) {
      // Scrolling five rows can discard one matching turn and leave 49 rows.
      prefix = Array(10).fill(idle.slice(0, 5)).flat();
    } else if (mode === 'numbered') {
      prefix = history;
    }
    const rows = [...prefix, ...idle];
    tmux.state.pane = rows.join('\n');
    const before = await read(hints);
    assert.ok(emptyPrompt(before, hints));
    const wrapped = HEARTBEAT_TEXT.split(' ');
    const input = [
      ...wrapped.slice(0, dropped),
      wrapped.slice(dropped).join(' '),
    ].join('\n  ');
    tmux.state.pane = rows
      .slice(dropped)
      .join('\n')
      .replace(/^› .*Ask Codex.*/mu, `› ${input}`);
    // The same screen can result from pasting the previous turn into
    // the composer. Only the scrollback offset distinguishes the two.
    offset = mode === 'pasted marker' ? rows.length - 4 : dropped;
    const after = await read(hints);
    if (
      mode === 'missing metadata' ||
      mode === 'disabled history' ||
      rollover
    ) {
      assert.ok(!typedLine(after, HEARTBEAT_TEXT, hints));
      assert.equal(promptInput(after, hints), null);
      return;
    }
    if (mode === 'pasted marker') {
      assert.match(
        promptInput(after, hints) ?? '',
        /^what is left in the queue/u
      );
      assert.ok(!typedLine(after, HEARTBEAT_TEXT, hints));
      return;
    }
    assert.equal(promptInput(after, hints), input);
    assert.ok(typedLine(after, HEARTBEAT_TEXT, hints));
  });
}

describe('safe tmux input', () => {
  /** @type {Harness} */
  let h;
  useDeliveryHarness(harness => {
    h = harness;
  });

  for (const chip of [
    '[Pasted Content 9999 chars]',
    '[Pasted text #1 +8 lines]',
    '[Pasted text]',
  ]) {
    it(`rejects an unrelated paste before Enter (${chip})`, async () => {
      const paste = h.tmux.pasteText;
      h.tmux.pasteText = async text => {
        await paste(text);
        h.tmux.state.pane = h.tmux.state.pane.replace(
          /\[Pasted Content \d+ chars\]/u,
          chip
        );
      };
      const result = await h.orchestrator.tmuxDriver.typeLine('short\nmessage');
      assert.equal(enters(h), 0);
      assert.equal(result, 'uncertain');
    });
  }

  for (const history of [false, true]) {
    it(`delivers at the cursor-verified Codex send footer (history: ${history})`, async () => {
      h.provider.paneHints = createCodexAdapter().paneHints;
      const full = fixture('codex-reply-about-trust');
      h.tmux.state.pane = history
        ? full
        : full.split('\n').slice(-3).join('\n');
      h.tmux.captureWithCursor = async () => {
        const text = await h.tmux.capture({ ansi: true });
        return {
          text,
          cursorRow: history ? 6 : 0,
          cursorColumn: 2,
          firstRow: 0,
        };
      };
      decide(h, 'A777');
      await tickThenAdvance(h, 36, 10_000);
      assert.equal(enters(h), 1);
      assert.equal(h.countOf('orchestrator.nudged'), 1);
      assert.ok(!h.orchestrator.runtime.decidedApprovals.has('A777'));
    });
  }

  for (const extra of ['', '\nSomething else']) {
    it(`checks the full literal multiline Codex owner paste (edited: ${Boolean(extra)})`, async () => {
      h.provider.paneHints = createCodexAdapter().paneHints;
      h.tmux.state.pane = fixture('codex-idle-composer');
      const paste = h.tmux.pasteText;
      const ownerText = 'Please review this\n• Bullet';
      h.tmux.pasteText = async text => {
        await paste(text);
        h.tmux.state.pane = h.tmux.state.pane.replace(
          /\[Pasted Content \d+ chars\]/u,
          () => text + extra
        );
      };
      h.tmux.sendKeys = async (...keys) => {
        h.tmux.typed.push(keys);
        const entry = h.tmux.typed[0];
        assert.ok(typeof entry === 'object' && 'paste' in entry);
        h.tmux.state.pane = fixture('codex-idle-composer').replace(
          /^› .*Ask Codex.*/mu,
          line => `› ${entry.paste}\n\n• Done\n\n${line}`
        );
      };
      const owner = await h.services.people.create({
        name: 'Owner',
        roles: ['owner'],
      });
      const posted = await h.services.requests.post({
        source: 'chat',
        personId: owner.id,
        fromLabel: owner.name,
        text: ownerText,
      });
      await waitUntil(() => h.tmux.typed.length > 0, {
        what: 'literal owner paste',
      });
      await h.orchestrator.tick();
      assert.equal(enters(h), extra ? 0 : 1);
      if (!extra) {
        assert.ok(h.orchestrator.runtime.guard.deliveredAt[requestKey(posted)]);
      }
    });
  }

  for (const footer of [
    '⏎ send   ⇧⏎ newline   ⌃T transcript   ⌃C quit',
    '? for shortcuts      98% context left',
  ]) {
    it(`requires a verified Codex composer boundary (${footer})`, async () => {
      h.provider.paneHints = createCodexAdapter().paneHints;
      for (const ending of ['\n\n› ', '']) {
        const pane = `› Keep this draft\n\n• Done${ending}\n  ${footer}`;
        h.tmux.state.pane = pane;
        assert.equal(promptInput(pane), null);
        decide(h, 'A777');
        await h.orchestrator.tick();
        assert.deepEqual(h.tmux.typed, []);
        assert.equal(h.tmux.state.pane, pane);
      }
    });
  }

  for (const marker of ['❯', '>']) {
    it(`preserves a Codex draft quoting a Claude frame (${marker})`, async () => {
      const hints = createCodexAdapter().paneHints;
      h.provider.paneHints = hints;
      const pane = `› Keep this draft\n\n────────────────────\n${marker} \n────────────────────\n  ? for shortcuts    98% context left`;
      h.tmux.state.pane = pane;
      assert.match(promptInput(pane, hints) ?? '', /Keep this draft/u);
      decide(h, 'A777');
      await h.orchestrator.tick();
      assert.deepEqual(h.tmux.typed, []);
      assert.equal(h.tmux.state.pane, pane);
    });
  }

  for (const ending of ['\n\n› ', '\n\n───\n› \n───']) {
    it(`leaves the first Codex draft alone when it ends in ${JSON.stringify(ending)}`, async () => {
      h.provider.paneHints = createCodexAdapter().paneHints;
      const draft = `Explain this paste:\n\n• Done${ending}`;
      const pane = `› ${draft}\n\n  ? for shortcuts      98% context left`;
      h.tmux.state.pane = pane;
      decide(h, 'A777');
      await h.orchestrator.tick();
      assert.deepEqual(h.tmux.typed, []);
      assert.equal(h.tmux.state.pane, pane);
      assert.ok(h.orchestrator.runtime.decidedApprovals.has('A777'));
    });
  }

  for (const codex of [false, true]) {
    const adapter = (codex ? createCodexAdapter : createClaudeAdapter)();
    const idle = codex ? fixture('codex-idle-composer') : claude;
    const marker = codex ? /› .*Ask Codex.*/u : /^❯ .*$/mu;
    const limit = codex
      ? "■ You've hit your usage limit. Try again in 2 hours."
      : "  ⎿  You've hit your weekly limit · resets Jan 3, 12am (UTC)";

    it(`ignores an editable ${adapter.id} limit notice even after clearing the draft`, async () => {
      h.provider.paneHints = adapter.paneHints;
      h.tmux.state.pane = idle.replace(
        marker,
        `${codex ? '›' : '❯'} Explain this notice:\n\n${limit}`
      );
      await h.orchestrator.tick();
      h.tmux.state.pane = idle;
      decide(h, 'A777');
      await h.orchestrator.tick();
      assert.equal(h.orchestrator.runtime.guard.usageLimit, null);
      assert.equal(enters(h), 1);
      assert.ok(!h.orchestrator.runtime.decidedApprovals.has('A777'));
    });

    it(`ignores a ${adapter.id} usage notice quoted in a reply continuation`, async () => {
      h.provider.paneHints = adapter.paneHints;
      const quoted = `${codex ? '•' : '⏺'} Example notice:\n  ${limit.trimStart()}`;
      h.tmux.state.pane = codex
        ? idle.replace(/• [^]+?\n\n›/u, `${quoted}\n\n›`)
        : idle.replace(/⏺ Nothing waits.*/u, quoted);
      await h.orchestrator.tick();
      h.tmux.state.pane = idle;
      decide(h, 'A777');
      await tickThenAdvance(h, 36, 10_000);
      assert.equal(h.orchestrator.runtime.guard.usageLimit, null);
      assert.equal(enters(h), 1);
      assert.ok(!h.orchestrator.runtime.decidedApprovals.has('A777'));
    });

    for (const code of [
      '  ```text\n  esc to interrupt\n  ```',
      '  esc to interrupt',
    ]) {
      it(`wakes despite a quoted ${adapter.id} interrupt control in ${JSON.stringify(code)}`, async () => {
        h.provider.paneHints = adapter.paneHints;
        const quoted = `${codex ? '• Done' : '⏺ Done'}\n\n${code}`;
        h.tmux.state.pane = codex
          ? idle.replace(/• [^]+?\n\n›/u, `${quoted}\n\n›`)
          : idle.replace(/⏺ Nothing waits.*/u, quoted);
        decide(h, 'A777');
        await h.orchestrator.tick();
        assert.equal(enters(h), 1);
        assert.ok(!h.orchestrator.runtime.decidedApprovals.has('A777'));
      });
    }
  }

  for (const path of ['owner chat', 'admin nudge']) {
    for (const [failure, edited] of [
      ['dropped', false],
      ['dropped', true],
      ['timed-out', false],
      ['timed-out', true],
    ]) {
      it(`recovers a ${failure} Enter for ${path} only while unchanged (edited: ${edited})`, async () => {
        const send = h.tmux.sendKeys;
        h.tmux.sendKeys = async (...keys) => {
          h.tmux.typed.push(keys);
          if (failure === 'timed-out') {
            throw new Error('tmux send-keys timed out');
          }
        };
        if (path === 'owner chat') {
          const owner = await h.services.people.create({
            name: 'Owner',
            roles: ['owner'],
          });
          await h.services.requests.post({
            text: 'First line\nNext line',
            source: 'chat',
            fromLabel: owner.name,
            personId: owner.id,
          });
          await waitUntil(() => enters(h) === 1, { what: 'the first Enter' });
        } else {
          await assert.rejects(
            h.orchestrator.nudge({ by: 'admin', text: 'keep me' }),
            /Delivery uncertain/
          );
        }
        h.tmux.sendKeys = send;
        if (edited) {
          h.tmux.state.pane = `${h.tmux.state.pane.trimEnd()} my edit`;
        }
        const draft = h.tmux.state.pane;
        decide(h, 'A777');
        await advanceThenTick(h, 36, 10_000);
        assert.equal(enters(h), edited ? 1 : 3);
        assert.equal(
          h.orchestrator.runtime.decidedApprovals.has('A777'),
          edited
        );
        if (edited) {
          assert.equal(h.tmux.state.pane, draft);
        }
      });
    }
  }

  it('records an admin nudge when tmux times out after applying Enter', async () => {
    const send = h.tmux.sendKeys;
    h.tmux.sendKeys = async (...keys) => {
      await send(...keys);
      throw new Error('tmux send-keys timed out');
    };
    await h.orchestrator.nudge({ by: 'admin', text: 'keep me' });
    await h.orchestrator.tick();
    assert.equal(enters(h), 1);
    assert.equal(h.countOf('orchestrator.nudged'), 1);
  });

  it('queues an admin nudge while the agent works and types it later', async () => {
    const idle = h.tmux.state.pane;
    h.tmux.state.pane = 'working\n* Thinking (esc to interrupt)\n';

    const result = await h.orchestrator.nudge({
      by: 'admin',
      text: 'look at the queue',
    });

    assert.match(result.messageId ?? '', /^wake_/u);
    assert.deepEqual(result, {
      ok: true,
      queued: true,
      messageId: result.messageId,
    });
    assert.equal(enters(h), 0);
    h.tmux.state.pane = idle;
    h.clock.advance(120_000);
    await h.orchestrator.tick();
    assert.equal(enters(h), 1);
  });
});
