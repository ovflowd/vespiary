import assert from 'node:assert/strict';
import { it } from 'node:test';

import { listProviders } from '#providers/registry.mjs';

import { queueMessage, queuedMessages } from '../wake-events.mjs';
import { alerts, enters } from './delivery-fixture.mjs';
import { holdEnter, advanceThenTick } from './delivery-helpers.mjs';
import { createHarness } from './fixtures/fakes.mjs';
import { paneFixture } from './fixtures/pane-fixture.mjs';

const text = `${'Read the entire report and check the queue.\n'.repeat(43)}End of report.`;
const claude = paneFixture('claude-idle-status-line');

const rule = '─'.repeat(90);
const grey = '\x1b[38;2;128;128;128m';
const codexBox = `${grey}${rule}\x1b[0m\n\x1b[1m›\x1b[0m \x1b[2mAsk Codex to do anything\x1b[0m\n${grey}${rule}\x1b[0m\n  GPT · ~/work\n  ← for agents · ? for shortcuts`;
const example = `${grey}Ask anything… "Fix broken tests"\x1b[0m`;
const openBox = `  ┃\n  ┃  ${example}\n  ┃\n  ┃  Build · Test Demo\n  ╹${'▀'.repeat(89)}\n  shift+tab agents  ctrl+p commands`;

for (const provider of listProviders()) {
  if (!provider.capabilities.interactive) {
    continue;
  }
  it(`delivers a multiline nudge in one paste through ${provider.id}`, async t => {
    const h = await createHarness();
    t.after(() => h.close());
    const { orchestrator, tmux } = h;
    await orchestrator.start();
    await orchestrator.tick();
    h.provider.paneHints = provider.paneHints;
    const codex = provider.id === 'codex';
    const open = !provider.paneHints.composer;
    const idle = codex ? codexBox : claude;
    tmux.state.pane = open ? openBox : idle;
    let message = '';
    tmux.pasteText = async line => {
      tmux.typed.push({ paste: line });
      message = line;
      if (open) {
        tmux.state.pane = openBox.replace(
          example,
          `\x1b[1m[Pasted ~${line.split('\n').length} lines]\x1b[0m`
        );
      } else if (codex) {
        tmux.state.pane = idle.replace(
          '\x1b[2mAsk Codex to do anything\x1b[0m',
          `[Pasted Content ${line.length} chars]`
        );
      } else {
        tmux.state.pane = idle.replace('❯ ', '❯ [Pasted text #1]');
      }
    };
    tmux.sendKeys = async (...keys) => {
      tmux.typed.push(keys);
      if (open) {
        const history = message
          .split('\n')
          .slice(-10)
          .map(row => `  ┃  ${row}`)
          .join('\n');
        tmux.state.pane = `${history}\n  ┃\n\n${openBox.replace(example, '\x1b[0m').replace('shift+tab', 'esc interrupt  shift+tab')}`;
      } else {
        const reply = codex ? '•' : '⏺';
        const box = codex ? idle : idle.slice(idle.indexOf('──'));
        tmux.state.pane = `${codex ? '›' : '❯'} ${message}\n\n${reply} Done\n\n${box}`;
      }
    };
    await orchestrator.nudge({ by: 'admin', text });
    assert.deepEqual(tmux.typed, [
      { paste: `[message from admin via Vespiary admin] ${text}` },
      ['Enter'],
    ]);
    assert.equal(h.countOf('orchestrator.nudged'), 1);
  });
}

it('acknowledges a queued paste submitted by hand before the next tick', async t => {
  const h = await createHarness();
  t.after(() => h.close());
  const { orchestrator, tmux } = h;
  await orchestrator.start();
  await orchestrator.tick();
  const restore = holdEnter(tmux);
  await queueMessage(orchestrator.runtime, { line: text, by: 'admin' });
  await orchestrator.tick();
  restore();
  await tmux.sendKeys('Enter');
  await advanceThenTick(h, 4, 60_000);
  const remaining = await queuedMessages(orchestrator.runtime);
  assert.deepEqual(remaining, []);
  assert.equal(h.countOf('orchestrator.nudged'), 1);
  assert.equal(
    tmux.typed.filter(entry => typeof entry === 'object' && 'paste' in entry)
      .length,
    1
  );
});

it('holds an unconfirmed paste across restart and lets later work through', async t => {
  const h = await createHarness();
  t.after(() => h.close());
  const { orchestrator, tmux } = h;
  await orchestrator.start();
  await orchestrator.tick();
  const restore = holdEnter(tmux);
  await queueMessage(orchestrator.runtime, { line: text, by: 'admin' });
  await orchestrator.tick();
  await advanceThenTick(h, 5, 60_000);
  assert.equal(alerts(h, 'orchestrator.delivery_uncertain'), 1);
  restore();
  await queueMessage(orchestrator.runtime, { line: 'next item', by: 'admin' });
  await orchestrator.tick();
  assert.ok(tmux.typed.includes('next item'));
  await orchestrator.restart({ by: 'admin' });
  const count = enters(h);
  await advanceThenTick(h, 3, 60_000);
  assert.equal(enters(h), count);
  const remaining = await queuedMessages(orchestrator.runtime);
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].line, text);
});

it('settles a late manual submission after an inconclusive history and an alert', async t => {
  const h = await createHarness();
  t.after(() => h.close());
  const { orchestrator, tmux } = h;
  await orchestrator.start();
  await orchestrator.tick();
  const idle = tmux.state.pane;
  const restore = holdEnter(tmux);
  await queueMessage(orchestrator.runtime, { line: text, by: 'admin' });
  await orchestrator.tick();
  tmux.state.pane = idle;
  await advanceThenTick(h, 3, 60_000);
  assert.equal(alerts(h, 'orchestrator.delivery_uncertain'), 1);
  restore();
  tmux.state.pane = `> ${text}\n\n⏺ Done\n\n> `;
  await advanceThenTick(h, 2, 60_000);
  const remaining = await queuedMessages(orchestrator.runtime);
  assert.deepEqual(remaining, []);
  assert.equal(h.countOf('orchestrator.nudged'), 1);
  assert.equal(enters(h), 3);
});

it('reports uncertainty to the sender and alerts without submitting an edited Claude paste', async t => {
  const h = await createHarness();
  t.after(() => h.close());
  const { orchestrator, tmux } = h;
  await orchestrator.start();
  await orchestrator.tick();
  const provider = listProviders().find(item => item.id === 'claude');
  assert.ok(provider);
  h.provider.paneHints = provider.paneHints;
  tmux.state.pane = claude;
  const edited = claude.replace('❯ ', '❯ [Pasted text #1] my draft');
  tmux.pasteText = async line => {
    tmux.typed.push({ paste: line });
    tmux.state.pane = edited;
  };
  await assert.rejects(
    orchestrator.nudge({ by: 'admin', text }),
    /Delivery uncertain/u
  );
  await advanceThenTick(h, 3, 60_000);
  assert.equal(alerts(h, 'orchestrator.nudge_pending'), 1);
  assert.equal(tmux.typed.length, 1);
  assert.equal(tmux.state.pane, edited);
});

it('retries Enter on a long single-line Claude chip without pasting twice', async t => {
  const h = await createHarness();
  t.after(() => h.close());
  const { orchestrator, tmux } = h;
  await orchestrator.start();
  await orchestrator.tick();
  const provider = listProviders().find(item => item.id === 'claude');
  assert.ok(provider);
  h.provider.paneHints = provider.paneHints;
  tmux.state.pane = claude;
  const line = 'x'.repeat(1544);
  await queueMessage(orchestrator.runtime, { line, by: 'admin' });
  tmux.pasteText = async payload => {
    tmux.typed.push({ paste: payload });
    tmux.state.pane = claude
      .replace('❯ ', '❯ [Pasted text #1]')
      .replace(/⏵⏵.*/u, 'paste again to expand');
  };
  tmux.sendKeys = async (...keys) => {
    tmux.typed.push(keys);
    if (enters(h) === 2) {
      tmux.state.pane = `❯ ${line}\n\n⏺ Done\n\n${claude.slice(claude.indexOf('──'))}`;
    }
  };
  await orchestrator.tick();
  assert.deepEqual(tmux.typed, [{ paste: line }, ['Enter'], ['Enter']]);
  const remaining = await queuedMessages(orchestrator.runtime);
  assert.deepEqual(remaining, []);
});
