import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { waitUntil } from '#test/wait.mjs';

import { createHarness } from '../fixtures/fakes.mjs';
import { MIN, enterPresses, pastedTexts, alertsOf, idle } from './helpers.mjs';

/** @import { Harness } from './helpers.mjs' */

describe('orchestrator controller (tmux mode)', () => {
  /** @type {Harness} */
  let h;
  beforeEach(async () => {
    h = await createHarness();
    await h.orchestrator.start();
  });
  afterEach(async () => {
    await h.close();
  });

  it('locks out starts across two timeouts and retains the recovered tmux session', async () => {
    const { orchestrator, services, provider, tmux, clock } = h;
    await orchestrator.tick();
    const original = orchestrator.runtime.session;
    await services.settings.update('orchestrator', { mode: 'headless' });
    const probe = tmux.probe;
    let attempts = 0;
    tmux.probe = async () => {
      attempts += 1;
      throw new Error('timed out');
    };
    await orchestrator.tick();
    await orchestrator.startSession({ by: 'admin' });
    await orchestrator.restart({ by: 'admin' });
    assert.equal(attempts, 1);
    clock.advance(10_000);
    await orchestrator.tick();
    assert.equal(attempts, 2);
    const blocked = await orchestrator.status();
    assert.equal(blocked.error, 'tmux probe indeterminate');
    assert.equal(tmux.state.alive, true);
    assert.equal(provider.turns.length, 0);
    tmux.probe = probe;
    clock.advance(20_000);
    await orchestrator.tick();
    const recovered = await orchestrator.status();
    assert.equal(recovered.error, null);
    assert.equal(orchestrator.runtime.session, original);
    assert.equal(tmux.sessions.length, 1);
    assert.equal(provider.turns.length, 0);
  });

  it('alerts once after three minutes and switches modes only on confirmed absence', async () => {
    const { orchestrator, services, provider, tmux, clock } = h;
    await orchestrator.tick();
    await services.settings.update('orchestrator', { mode: 'headless' });
    const probe = tmux.probe;
    tmux.probe = async () => ({ state: 'unknown' });
    await orchestrator.tick();
    clock.advance(3 * MIN - 1);
    await orchestrator.tick();
    const kind = 'orchestrator.probe_indeterminate';
    assert.equal(alertsOf(h, kind).length, 0);
    clock.advance(1);
    await orchestrator.tick();
    clock.advance(MIN);
    await orchestrator.tick();
    assert.equal(alertsOf(h, kind).length, 1);
    assert.equal(provider.turns.length, 0);
    tmux.probe = probe;
    tmux.state.alive = false;
    clock.advance(MIN);
    await orchestrator.tick();
    await idle(h);
    assert.equal(provider.turns.length, 1);
    assert.equal(tmux.sessions.length, 1);
  });

  it('keeps nudges, owner chat and pane capture on tmux until explicit restart', async () => {
    const { orchestrator, services, provider, tmux } = h;
    await orchestrator.tick();
    await services.settings.update('orchestrator', { mode: 'headless' });
    await orchestrator.startSession({ by: 'admin' });
    await orchestrator.nudge({ by: 'admin' });
    await orchestrator.nudge({ by: 'admin', text: 'still there?' });
    const owner = await services.people.create({
      name: 'Alice',
      roles: ['owner'],
    });
    await services.requests.post({
      text: 'hello',
      source: 'chat',
      fromLabel: 'Alice',
      personId: owner.id,
    });
    await waitUntil(() => enterPresses(h) === 3, {
      what: 'both nudges and chat',
    });
    assert.match(pastedTexts(h)[0] ?? '', /hello/);
    const pane = await orchestrator.pane();
    assert.equal(pane.mode, 'tmux');
    assert.ok(pane.text);
    const status = await orchestrator.status();
    assert.equal(status.mode, 'tmux');
    assert.equal(
      status.modeChange,
      'mode change pending: headless (applies on restart)'
    );
    assert.equal(provider.turns.length, 0);
    const restarted = await orchestrator.restart({ by: 'admin' });
    assert.equal(restarted.mode, 'headless');
    assert.equal(restarted.modeChange, undefined);
    assert.equal(tmux.state.alive, false);
    await idle(h);
    assert.equal(provider.turns.length, 1);
  });

  it('keeps tmux on hook refresh and adopts the saved mode after pane loss', async () => {
    const { orchestrator, services, provider, tmux } = h;
    await orchestrator.tick();
    await services.settings.update('orchestrator', { mode: 'headless' });
    await services.settings.update('security', { gate: { enabled: false } });
    await orchestrator.tick();
    await orchestrator.tick();
    const refreshed = await orchestrator.status();
    assert.equal(refreshed.session?.mode, 'tmux');
    assert.equal(tmux.sessions.length, 2);
    assert.equal(provider.turns.length, 0);
    await orchestrator.stop();
    await orchestrator.start();
    await orchestrator.tick();
    const adopted = await orchestrator.status();
    assert.equal(adopted.session?.mode, 'tmux');
    assert.equal(adopted.session?.reason, 'adopted a running session');
    tmux.state.alive = false;
    await orchestrator.tick();
    await waitUntil(() => provider.turns.length === 1, {
      what: 'the recovery turn',
    });
    await idle(h);
    const recovered = await orchestrator.status();
    assert.equal(recovered.session?.mode, 'headless');
    assert.equal(tmux.sessions.length, 2);
    assert.equal(provider.turns.length, 1);
  });

  it('keeps probing and alerts when both restart signals fail', async t => {
    const { orchestrator, services, tmux, clock } = h;
    const child = new ChildProcess();
    Object.defineProperty(child, 'pid', { value: 4242 });
    const stopping = Promise.withResolvers();
    /** @type {unknown[]} */
    const signals = [];
    // The pid is made up, so no signal may leave this test.
    t.mock.method(
      process,
      'kill',
      (/** @type {number} */ _pid, /** @type {unknown} */ signal) => {
        if (signal === 0) {
          return true;
        }
        signals.push(signal);
        stopping.resolve(null);
        throw new Error('kill failed');
      }
    );
    orchestrator.headless.spawn = () => child;
    await services.settings.update('orchestrator', { mode: 'headless' });
    await orchestrator.tick();
    await waitUntil(() => child.listenerCount('close') > 0, {
      what: 'headless child',
    });
    await services.settings.update('orchestrator', { mode: 'tmux' });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const restart = orchestrator.restart({ by: 'admin' });
    await stopping.promise;
    await orchestrator.tick();
    assert.deepEqual(signals, ['SIGTERM']);
    const kind = 'orchestrator.termination_failed';
    t.mock.timers.tick(29_999);
    assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
    assert.equal(alertsOf(h, kind).length, 0);
    t.mock.timers.tick(1);
    const status = await restart;
    t.mock.timers.reset();
    assert.match(
      status.error ?? '',
      /termination failed: pid 4242 still alive/
    );
    assert.match(
      status.error ?? '',
      /old session not confirmed dead since \d\d:\d\d/
    );
    assert.match(
      String(alertsOf(h, kind)[0]?.data.text),
      /Confirm the process is gone/
    );
    clock.advance(4 * MIN);
    await orchestrator.tick();
    await orchestrator.startSession({ by: 'admin' });
    await orchestrator.restart({ by: 'admin' });
    assert.equal(alertsOf(h, kind).length, 1);
    assert.equal(tmux.sessions.length, 0);
    Object.assign(child, { exitCode: 1 });
    child.emit('close', 1);
    await waitUntil(() => orchestrator.headless.probe() === 'present', {
      what: 'late exit',
    });
    await orchestrator.restart({ by: 'admin' });
    assert.equal(tmux.sessions.length, 1);
  });

  it('holds a headless turn after a child error until close confirms exit', async () => {
    const { orchestrator, services, tmux, clock } = h;
    const child = new ChildProcess();
    orchestrator.headless.spawn = () => child;
    await services.settings.update('orchestrator', { mode: 'headless' });
    await orchestrator.tick();
    await waitUntil(() => child.listenerCount('close') > 0, {
      what: 'headless child',
    });
    child.emit('error', new Error('kill failed'));
    await services.settings.update('orchestrator', { mode: 'tmux' });
    await orchestrator.tick();
    const status = await orchestrator.restart({ by: 'admin' });
    assert.equal(status.error, 'headless probe indeterminate');
    assert.equal(tmux.sessions.length, 0);
    child.emit('close', 1);
    await waitUntil(() => orchestrator.headless.probe() === 'present', {
      what: 'turn completion',
    });
    clock.advance(10_000);
    await orchestrator.restart({ by: 'admin' });
    assert.equal(tmux.sessions.length, 1);
  });

  it('retains a live headless session and recovers in tmux once it is gone', async () => {
    const { orchestrator, services, tmux } = h;
    await services.settings.update('orchestrator', { mode: 'headless' });
    await orchestrator.tick();
    await idle(h);
    await services.settings.update('orchestrator', { mode: 'tmux' });
    await orchestrator.startSession({ by: 'admin' });
    await orchestrator.nudge({ by: 'admin' });
    await waitUntil(() => h.provider.turns.length === 2, {
      what: 'headless nudge',
    });
    await idle(h);
    const pane = await orchestrator.pane();
    assert.equal(pane.mode, 'headless');
    assert.equal(tmux.sessions.length, 0);
    await orchestrator.stop();
    await orchestrator.start();
    await orchestrator.tick();
    const recovered = await orchestrator.status();
    assert.equal(recovered.session?.mode, 'tmux');
    assert.equal(tmux.sessions.length, 1);
  });
});
