import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { claude, configure, fakes, h, tick } from './failover-fixture.mjs';
import { DRAFT_PANE, READY_PANE } from './fixtures/fakes.mjs';

describe('a replaced credential', () => {
  it('starts the configured provider again before it gets more work', async () => {
    await configure({ account: claude });
    await tick();
    await h.services.accounts.update(claude, { secret: 'another key' });
    const { tmuxDriver } = h.orchestrator;
    const sent = await tmuxDriver.typeLine('private');
    assert.notEqual(sent, 'sent');
    assert.deepEqual(h.tmux.typed, []);
    h.tmux.state.pane = DRAFT_PANE;
    await tick();
    assert.equal(h.tmux.sessions.length, 1, 'the draft is kept');
    h.tmux.state.pane = READY_PANE;
    await tick();
    assert.equal(h.tmux.sessions.length, 2);
    assert.equal(fakes.claude.builds.at(-1)?.resume, true);
    await tick();
    assert.equal(h.tmux.sessions.length, 2, 'once');
  });

  it('leaves a session from before the update alone', async () => {
    await tick();
    const { runtime } = h.orchestrator;
    const key = `started:${h.nodeId}:claude`;
    const { credential, ...old } = await runtime.kvGet(key);
    assert.ok(credential);
    await runtime.kvSet(key, old);
    await runtime.kvDelete(`pane:${h.nodeId}`);
    await h.orchestrator.stop();
    await h.orchestrator.start();
    await tick();
    assert.equal(h.tmux.sessions.length, 1);
    const allowed = await runtime.maySend('a test');
    assert.equal(allowed, true);
    const status = await h.orchestrator.status();
    assert.equal(JSON.stringify(status).includes(credential), false);
  });
});
