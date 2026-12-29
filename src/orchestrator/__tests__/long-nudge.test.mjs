import assert from 'node:assert/strict';
import { it } from 'node:test';

import { PROVIDER_IDS } from '#config/constants.mjs';
import { createClaudeAdapter } from '#providers/claude/index.mjs';
import { createCodexAdapter } from '#providers/codex/index.mjs';

import { createTmux } from '../tmux/client.mjs';
import { queuedMessages } from '../wake-events.mjs';
import { alerts, enters, finishTurn } from './delivery-fixture.mjs';
import { createFakeProvider, createHarness } from './fixtures/fakes.mjs';
import { paneFixture } from './fixtures/pane-fixture.mjs';

const message = Array.from(
  { length: 16 },
  (_, i) =>
    `Line ${i + 1}. Review the waiting requests and check which jobs are ready for a decision.`
).join('\n');

for (const provider of [createClaudeAdapter(), createCodexAdapter()]) {
  const codex = provider.id === 'codex';
  for (const queued of [false, true]) {
    it(`submits a long ${provider.id} paste once (queued: ${queued})`, async t => {
      const h = await createHarness();
      t.after(() => h.close());
      h.provider.paneHints = provider.paneHints;
      await h.orchestrator.start();
      await h.orchestrator.tick();
      const { tmux } = h;
      const idle = paneFixture(
        codex ? 'codex-idle-composer' : 'claude-idle-status-line'
      );
      const busy = codex
        ? '• Working (1s • esc to interrupt)'
        : '* Thinking (esc to interrupt)';
      tmux.state.pane = queued ? busy : idle;
      const paste = tmux.pasteText;
      tmux.pasteText = async text => {
        await paste(text);
        if (!codex) {
          tmux.state.pane = tmux.state.pane.replace(
            /\[Pasted Content \d+ chars\]/u,
            '[Pasted text #1]'
          );
        }
      };
      const send = tmux.sendKeys;
      tmux.sendKeys = async (...keys) => {
        if (keys[0] === 'Enter' && enters(h) === 0) {
          tmux.typed.push(keys);
          return;
        }
        await send(...keys);
      };
      const result = await h.orchestrator.nudge({ by: 'admin', text: message });
      assert.equal(Boolean(result.queued), queued);
      tmux.state.pane = queued ? idle : tmux.state.pane;
      for (let i = 0; i < 4; i++) {
        h.clock.advance(10_000);
        await h.orchestrator.tick();
      }
      assert.equal(enters(h), 2);
      assert.equal(
        tmux.typed.filter(
          entry => typeof entry === 'object' && 'paste' in entry
        ).length,
        1
      );
      assert.equal(h.countOf('orchestrator.nudged'), 1);
      if (queued) {
        const event = h.recorded.find(
          item => item.type === 'orchestrator.nudged'
        );
        assert.equal(event?.data.receipt, result.receipt);
      }
    });
  }
}

for (const queued of [false, true]) {
  it(`submits a short Codex nudge with a tab once (queued: ${queued})`, async t => {
    const h = await createHarness();
    t.after(() => h.close());
    h.provider.paneHints = createCodexAdapter().paneHints;
    await h.orchestrator.start();
    await h.orchestrator.tick();
    const { tmux } = h;
    const idle = paneFixture('codex-idle-composer');
    tmux.state.pane = queued ? '• Working (1s • esc to interrupt)' : idle;
    const result = await h.orchestrator.nudge({
      by: 'admin',
      text: 'review\tbuild output',
    });
    assert.equal(Boolean(result.queued), queued);
    if (queued) {
      tmux.state.pane = idle;
      await h.orchestrator.tick();
    }
    assert.deepEqual(tmux.typed, [
      '[message from admin via Vespiary admin] review build output',
      ['Enter'],
    ]);
    assert.equal(h.countOf('orchestrator.nudged'), 1);
  });
}

for (const [mode, stage] of /** @type {const} */ ([
  ['immediate', 'load-buffer'],
  ['queued', 'load-buffer'],
  ['queued', 'paste-buffer'],
])) {
  it(`handles ${mode} nudge delivery when ${stage} fails once`, async t => {
    const h = await createHarness();
    t.after(() => h.close());
    await h.orchestrator.start();
    await h.orchestrator.tick();
    const { tmux } = h;
    const idle = tmux.state.pane;
    const paste = tmux.pasteText;
    let loaded = '';
    let failed = false;
    tmux.pasteText = createTmux({
      run: async ([command], input) => {
        if (command === 'load-buffer') {
          loaded = input ?? '';
        } else if (command === 'paste-buffer') {
          await paste(loaded);
        }
        if (command === stage && !failed) {
          failed = true;
          throw new Error(`lost tmux response to ${command}`);
        }
        return '';
      },
    }).pasteText;

    if (mode === 'immediate') {
      await assert.rejects(
        h.orchestrator.nudge({ by: 'admin', text: message }),
        {
          code: 'E_UNAVAILABLE',
          message: 'tmux could not prepare the paste. No nudge text was sent.',
        }
      );
      assert.ok(failed);
      assert.deepEqual(tmux.typed, []);
      assert.equal(tmux.state.pane, idle);
      const pending = await queuedMessages(h.orchestrator.runtime);
      assert.deepEqual(pending, []);
      assert.equal(alerts(h, 'orchestrator.delivery_uncertain'), 0);
      return;
    }

    tmux.state.pane = '* Thinking (esc to interrupt)\n';
    const result = await h.orchestrator.nudge({ by: 'admin', text: message });
    assert.equal(result.queued, true);
    tmux.state.pane = idle;
    await h.orchestrator.tick();
    assert.ok(failed);
    assert.equal(enters(h), 0);
    const retained = stage === 'load-buffer';
    const pending = await queuedMessages(h.orchestrator.runtime);
    assert.deepEqual(
      pending.map(item => item.receipt),
      retained ? [result.receipt] : []
    );
    assert.equal(
      alerts(h, 'orchestrator.delivery_uncertain'),
      retained ? 0 : 1
    );
    for (let i = 0; i < 4; i++) {
      h.clock.advance(10_000);
      await h.orchestrator.tick();
    }
    assert.equal(enters(h), retained ? 1 : 0);
    const receipts = h.recorded.filter(
      item => item.type === 'orchestrator.nudged'
    );
    assert.deepEqual(
      receipts.map(item => item.data.receipt),
      retained ? [result.receipt] : []
    );
    assert.equal(
      tmux.typed.filter(entry => typeof entry === 'object' && 'paste' in entry)
        .length,
      1
    );
  });
}

it('raises an alert when a queued nudge stays in the composer', async t => {
  const h = await createHarness();
  t.after(() => h.close());
  await h.orchestrator.start();
  await h.orchestrator.tick();
  const { tmux } = h;
  const idle = tmux.state.pane;
  tmux.state.pane = '* Thinking (esc to interrupt)\n';
  const result = await h.orchestrator.nudge({ by: 'admin', text: message });
  assert.equal(result.queued, true);
  tmux.state.pane = idle;
  tmux.sendKeys = async (...keys) => {
    tmux.typed.push(keys);
  };
  for (let i = 0; i < 15; i++) {
    h.clock.advance(10_000);
    await h.orchestrator.tick();
  }
  assert.equal(alerts(h, 'orchestrator.delivery_uncertain'), 1);
  const alert = h.recorded.find(
    event => event.data.kind === 'orchestrator.delivery_uncertain'
  );
  assert.deepEqual(alert?.data.details, {
    by: 'admin',
    receipt: result.receipt,
  });
  assert.equal(h.countOf('orchestrator.nudged'), 0);
  assert.equal(
    tmux.typed.filter(entry => typeof entry === 'object' && 'paste' in entry)
      .length,
    1
  );
  assert.ok(
    tmux.typed.every(entry => !Array.isArray(entry) || entry[0] === 'Enter')
  );
});

for (const id of PROVIDER_IDS) {
  it(`delivers a multiline nudge in a headless ${id} turn`, async t => {
    const provider = createFakeProvider();
    provider.id = id;
    const h = await createHarness({ provider });
    t.after(() => h.close());
    if (id === 'perplexity') {
      await h.services.settings.update('providers', {
        perplexity: { enabled: true },
      });
    }
    await h.services.settings.update('orchestrator', {
      mode: 'headless',
      provider: id,
    });
    await h.orchestrator.start();
    await h.orchestrator.tick();
    await finishTurn(h);
    await h.orchestrator.nudge({ by: 'admin', text: message });
    await h.orchestrator.tick();
    await finishTurn(h);
    assert.ok(provider.turns.at(-1)?.initialPrompt?.includes(message));
    assert.deepEqual(h.tmux.typed, []);
    assert.equal(h.countOf('orchestrator.nudged'), 1);
  });
}
