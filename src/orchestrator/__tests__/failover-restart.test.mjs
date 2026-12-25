import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { waitUntil } from '#test/wait.mjs';

import {
  CODEX_DRAFT,
  CODEX_READY,
  MIN,
  claude,
  configure,
  fakes,
  h,
  limit,
  login,
  moveAlerts,
  moves,
  provider,
  recover,
  running,
  tick,
} from './failover-fixture.mjs';
import { DRAFT_PANE, READY_PANE } from './fixtures/fakes.mjs';

describe('a restart during an outage', () => {
  it('takes over the pane a daemon restart left, whichever provider it runs', async () => {
    const codex = await login('codex');
    await tick();
    await limit(claude);
    await tick();
    h.tmux.state.pane = CODEX_READY;
    await h.orchestrator.stop();
    await h.orchestrator.start();
    await tick();
    const adopted = await running();
    assert.equal(adopted.accountId, codex);
    assert.equal(adopted.from, 'claude');
    assert.equal(h.tmux.sessions.length, 2, 'nothing started again');
  });

  it('moves a pane whose provider went away while the daemon was down', async () => {
    await login('grok');
    await configure({ account: claude, fallbacks: ['grok'] });
    await tick();
    await h.orchestrator.stop();
    await h.services.accounts.update(claude, { enabled: false });
    h.tmux.state.pane = DRAFT_PANE;
    await h.orchestrator.start();
    await tick();
    const kept = await running();
    assert.equal(kept.provider, 'claude');
    assert.match(String(kept.error), /draft in prompt/);
    h.tmux.state.pane = READY_PANE;
    await tick();
    const now = await provider();
    assert.equal(now, 'grok');
  });

  it('leaves a fallback that lost its account while the daemon was down', async () => {
    const codex = await login('codex');
    await tick();
    await limit(claude);
    await tick();
    await h.orchestrator.stop();
    await recover(claude);
    await h.services.accounts.update(codex, { enabled: false });
    h.tmux.state.pane = CODEX_DRAFT;
    await h.orchestrator.start();
    await tick();
    const kept = await running();
    assert.equal(kept.accountId, codex);
    assert.match(String(kept.error), /draft in prompt/);
    h.tmux.state.pane = CODEX_READY;
    await tick();
    const now = await running();
    assert.equal(now.accountId, claude);
  });

  it('knows a pane by the provider it was started with, not by a saved change', async () => {
    await login('codex');
    await tick();
    await configure({ provider: 'codex' });
    await h.orchestrator.stop();
    await h.orchestrator.start();
    await tick();
    const now = await running();
    assert.equal(now.provider, 'claude');
    assert.equal(h.tmux.sessions.length, 1);
  });

  it('replaces a pane that ended while the daemon was down', async () => {
    await login('grok');
    await tick();
    await h.orchestrator.stop();
    await limit(claude);
    h.tmux.state.dead = true;
    await h.orchestrator.start();
    await tick();
    const now = await provider();
    assert.equal(now, 'grok');
    assert.equal(h.tmux.state.alive, false);
  });

  it('starts by hand on a fallback, and on the configured provider as soon as it can', async () => {
    const { orchestrator } = h;
    await login('grok');
    await tick();
    await orchestrator.stopSession({ by: 'admin' });
    await limit(claude);
    await orchestrator.startSession({ by: 'admin' });
    await waitUntil(() => !orchestrator.headless.running, { what: 'a turn' });
    const started = await running();
    assert.equal(started.provider, 'grok');
    assert.equal(started.reason, 'account claude is usage limited');

    await recover(claude);
    await orchestrator.restart({ by: 'admin' });
    const back = await running();
    assert.equal(back.provider, 'claude');
    assert.equal(back.from, undefined);
    assert.deepEqual(moves(), [
      'The orchestrator moved from Claude Code to Grok: account claude is usage limited. It works without the confirmation gate there.',
      'The orchestrator is back on Claude Code.',
    ]);
    assert.equal(moveAlerts().at(-1)?.data.severity, 'success');
  });

  it('refuses a start by hand with the reason when nothing can run', async () => {
    await limit(claude);
    await assert.rejects(
      h.orchestrator.startSession({ by: 'admin' }),
      /Claude Code cannot start: account claude is usage limited/
    );
  });

  it('asks for the terms review instead of starting elsewhere by hand', async () => {
    await login('grok');
    await h.services.accounts.remove(claude);
    await h.services.accounts.create({
      provider: 'claude',
      label: 'unreviewed',
      authKind: 'api_key',
      secret: 'test',
    });
    await assert.rejects(
      h.orchestrator.startSession({ by: 'admin' }),
      /Claude Code cannot start: terms review needed/
    );
  });

  it('keeps a conversation that works when a restart by hand meets a short error', async () => {
    const { orchestrator } = h;
    await login('grok');
    await tick();
    await h.services.accounts.setError(claude, 'rate limited: 429');
    await configure({ model: 'sonnet' });
    await assert.rejects(
      orchestrator.restart({ by: 'admin' }),
      /Claude Code cannot start: account claude is cooling down/
    );
    await tick();
    const kept = await running();
    assert.equal(kept.provider, 'claude');
    assert.equal(h.tmux.state.kills, 0);
    assert.deepEqual(moves(), []);

    h.clock.advance(15 * MIN);
    await orchestrator.restart({ by: 'admin' });
    assert.equal(fakes.claude.builds.at(-1)?.model, 'sonnet');
  });

  it('restarts a fallback by hand while its own provider cools down', async () => {
    const { orchestrator } = h;
    const codex = await login('codex');
    await tick();
    await limit(claude);
    await tick();
    await recover(claude);
    await h.services.accounts.setError(claude, 'rate limited: 429');
    await orchestrator.restart({ by: 'admin' });
    const now = await running();
    assert.equal(now.accountId, codex);
    assert.equal(h.tmux.sessions.length, 3);
    assert.equal(moves().length, 1, 'nothing moved');
  });

  it('says nothing about a fallback while it is stopped', async () => {
    const { orchestrator } = h;
    await login('grok');
    await tick();
    await limit(claude);
    await tick();
    await orchestrator.stopSession({ by: 'admin' });
    const status = await orchestrator.status();
    assert.equal(status.provider, 'claude');
    assert.equal(status.failover, undefined);
  });
});
