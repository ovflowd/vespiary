import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createClaudeAdapter } from '#providers/claude/index.mjs';
import { USUAL_FALLBACKS } from '#web/lib/orchestrator-fallbacks.mjs';

import {
  CODEX_DRAFT,
  CODEX_READY,
  HOUR,
  MIN,
  OUTAGE,
  ask,
  broken,
  checked,
  claude,
  configure,
  fake,
  fakes,
  h,
  limit,
  login,
  moves,
  provider,
  recover,
  run,
  running,
  tick,
} from './failover-fixture.mjs';

describe('which fallbacks may run', () => {
  it('checks an account before it gets work, trying each one once', async t => {
    // With equal draws the heavier account comes first.
    t.mock.method(Math, 'random', () => 0.5);
    await login('grok', { label: 'first', weight: 5 });
    const second = await login('grok', { label: 'second' });
    broken.add('first');
    await tick();
    assert.deepEqual(checked, [], 'nothing is checked while Claude works');
    await limit(claude);
    await tick();
    await tick();
    const now = await running();
    assert.equal(now.accountId, second);
    assert.deepEqual(checked, ['first', 'second']);
  });

  it('checks a login again after a day, and never one that just failed', async () => {
    const grok = await login('grok');
    await h.services.accounts.test(grok);
    broken.add('grok');
    checked.length = 0;
    h.clock.advance(24 * HOUR);
    await tick();
    await limit(claude);
    for (let pass = 0; pass < 3; pass++) {
      await tick();
    }
    const now = await provider();
    assert.equal(now, 'claude');
    assert.deepEqual(checked, ['grok']);
  });

  it('follows a listed order, and stays put with an empty list', async () => {
    await login('grok');
    await login('codex');
    await tick();
    await configure({ fallbacks: [] });
    await limit(claude);
    await tick();
    const kept = await provider();
    assert.equal(kept, 'claude');
    await configure({ fallbacks: ['claude', 'codex', 'codex', 'grok'] });
    await tick();
    const moved = await provider();
    assert.equal(moved, 'codex');
  });

  it('stays on its provider until fallbacks are turned on', async () => {
    await login('grok');
    await configure({ fallbacks: null });
    await tick();
    await limit(claude);
    await tick();
    const kept = await provider();
    assert.equal(kept, 'claude');
    await configure({ fallbacks: USUAL_FALLBACKS });
    await tick();
    const moved = await provider();
    assert.equal(moved, 'grok');
  });

  for (const accountFailover of [false, true]) {
    it(`keeps a ${accountFailover ? 'preferred' : 'pinned'} account on its provider unless fallbacks are listed`, async () => {
      await login('grok');
      await configure({ account: claude, accountFailover, fallbacks: null });
      await tick();
      await limit(claude);
      await tick();
      const kept = await provider();
      assert.equal(kept, 'claude');
      await configure({ fallbacks: ['grok'] });
      await tick();
      const moved = await provider();
      assert.equal(moved, 'grok');
    });
  }

  it('keeps a local model on this node unless fallbacks are listed', async () => {
    fakes.ollama = fake('ollama', createClaudeAdapter(), OUTAGE);
    await login('grok');
    await configure({
      provider: 'ollama',
      model: 'qwen3',
      effort: null,
      mode: 'headless',
      fallbacks: null,
    });
    await ask();
    await run(HOUR);
    assert.ok(fakes.ollama.turns.length > 1);
    assert.equal(fakes.grok.turns.length, 0);
    assert.deepEqual(moves(), []);

    await configure({ fallbacks: ['grok'] });
    await tick();
    const now = await provider();
    assert.equal(now, 'grok');
  });

  it('gives no more work to a fallback that was taken off the list, and ends it', async () => {
    await login('codex');
    await tick();
    await limit(claude);
    await tick();
    h.tmux.state.pane = CODEX_DRAFT;
    h.clock.advance(MIN);
    await configure({ fallbacks: [] });
    const { tmuxDriver } = h.orchestrator;
    const sent = await tmuxDriver.typeLine('private');
    assert.notEqual(sent, 'sent');
    assert.deepEqual(h.tmux.typed, []);
    await tick();
    const kept = await running();
    assert.equal(kept.provider, 'codex', 'the draft is kept');

    h.tmux.state.pane = CODEX_READY;
    await tick();
    await tick();
    const ended = await running();
    assert.equal(ended.provider, undefined);
    assert.equal(ended.state, 'failed');
    assert.equal(
      ended.error,
      'account claude is usage limited until 2026-01-02 00:00 UTC'
    );
    assert.deepEqual(moves().slice(1), [
      'The orchestrator stopped on OpenAI Codex: it is no longer a fallback, and no other provider can run. It starts again once one can.',
    ]);

    await recover(claude);
    await tick();
    await tick();
    const back = await provider();
    assert.equal(back, 'claude');
    assert.equal(moves().at(-1), 'The orchestrator is back on Claude Code.');
    assert.equal(moves().length, 3);
  });

  it('starts a fallback again on a replaced credential before it gets more work', async () => {
    const codex = await login('codex');
    await tick();
    await limit(claude);
    await tick();
    h.tmux.state.pane = CODEX_READY;
    await tick();
    const started = h.tmux.sessions.length;
    await h.services.accounts.update(codex, { secret: 'another key' });
    const { tmuxDriver } = h.orchestrator;
    const sent = await tmuxDriver.typeLine('private');
    assert.notEqual(sent, 'sent');
    assert.deepEqual(h.tmux.typed, []);
    h.tmux.state.pane = CODEX_DRAFT;
    await tick();
    assert.equal(h.tmux.sessions.length, started, 'the draft is kept');

    h.tmux.state.pane = CODEX_READY;
    await tick();
    assert.equal(h.tmux.sessions.length, started + 1);
    const now = await running();
    assert.equal(now.accountId, codex);
    assert.equal(now.reason, 'account claude is usage limited');
    assert.deepEqual(checked, ['codex', 'codex'], 'the new key is checked');
    h.tmux.state.pane = CODEX_READY;
    const resent = await tmuxDriver.typeLine('hello');
    assert.equal(resent, 'sent');
  });
});
