import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createClaudeAdapter } from '#providers/claude/index.mjs';
import { waitUntil } from '#test/wait.mjs';

import { createHarness } from './fixtures/fakes.mjs';
import { paneFixture as fixture } from './fixtures/pane-fixture.mjs';

const TICK = 10_000;
const MIN = 60_000;

describe('how the alerts of an orchestrator end', () => {
  /** @type {Awaited<ReturnType<typeof createHarness>>} */
  let h;

  beforeEach(async () => {
    h = await createHarness();
    await h.orchestrator.start();
  });
  afterEach(() => h.close());

  /** @returns {Promise<{ open: unknown[], over: unknown[] }>} The kinds still
   * open, and why the others are over */
  const alerts = async () => {
    const { eventsLog } = h.services;
    await eventsLog.sweepAlerts();
    const open = await eventsLog.recent({ alerts: 'open' });
    const past = await eventsLog.recent({ alerts: 'history' });
    return {
      open: open.map(e => e.data.kind),
      over: past.flatMap(e => (e.data.resolution ? [e.data.resolution] : [])),
    };
  };

  /** @param {number} [ms] - Time until the next guard pass */
  const tick = async (ms = TICK) => {
    h.clock.advance(ms);
    await h.orchestrator.tick();
  };

  /** Starts, shows its prompt for one pass, then exits 20 s after its start. */
  const crash = async () => {
    await tick();
    h.tmux.state.alive = false;
    await tick();
  };

  it('keeps a crash loop open although each start shows its prompt', async () => {
    await h.orchestrator.tick();
    for (let exit = 1; exit <= 8; exit++) {
      await crash();
      const { open } = await alerts();
      assert.deepEqual(open, exit < 3 ? [] : ['orchestrator.failed']);
      await tick(11 * MIN);
    }
    const { eventsLog } = h.services;
    const [seen] = await eventsLog.recent({ alerts: 'open' });
    await eventsLog.dismissAlerts([seen.id]);
    await crash();
    const repeated = await alerts();
    assert.deepEqual(repeated, {
      open: ['orchestrator.failed'],
      over: ['Dismissed'],
    });
    await tick(11 * MIN);
    await tick(MIN);
    const lasting = await alerts();
    assert.deepEqual(lasting, {
      open: [],
      over: ['Orchestrator started', 'Dismissed'],
    });
    h.tmux.state.alive = false;
    await tick();
    for (let exit = 1; exit <= 3; exit++) {
      await crash();
      await tick(11 * MIN);
    }
    const again = await alerts();
    assert.deepEqual(again.open, ['orchestrator.failed']);
  });

  it('alerts again after someone switched a failing orchestrator off and on', async () => {
    const { settings } = h.services;
    await h.orchestrator.tick();
    for (let exit = 1; exit <= 3; exit++) {
      await crash();
      await tick(11 * MIN);
    }
    await settings.update('orchestrator', { enabled: false });
    await tick();
    const off = await alerts();
    assert.deepEqual(off, {
      open: [],
      over: ['Orchestrator disabled in the settings'],
    });
    await settings.update('orchestrator', { enabled: true });
    await tick();
    for (let exit = 1; exit <= 3; exit++) {
      await crash();
      await tick(11 * MIN);
    }
    const { open } = await alerts();
    assert.deepEqual(open, ['orchestrator.failed']);
  });

  it('ends an alert an earlier daemon raised once a session lasts', async () => {
    await h.orchestrator.runtime.alert('orchestrator.failed', 'error', 'Exits');
    await h.orchestrator.tick();
    await tick();
    const early = await alerts();
    assert.deepEqual(early.open, ['orchestrator.failed']);
    await tick(MIN);
    const { open } = await alerts();
    assert.deepEqual(open, []);
  });

  it('keeps the alert about a process that will not stop until it is gone', async t => {
    const { orchestrator, services } = h;
    const child = new ChildProcess();
    Object.defineProperty(child, 'pid', { value: 4242 });
    const stopping = Promise.withResolvers();
    // The pid is made up, so no signal may leave this test.
    const kill = t.mock.method(
      process,
      'kill',
      (/** @type {number} */ _pid, /** @type {unknown} */ signal) => {
        if (signal === 0) {
          return true;
        }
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
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const stop = orchestrator.stopSession({ by: 'admin' });
    await stopping.promise;
    t.mock.timers.tick(30_000);
    const status = await stop;
    t.mock.timers.reset();
    assert.equal(status.state, 'stopped');
    assert.match(status.error ?? '', /pid 4242 still alive/);
    const stuck = await alerts();
    assert.deepEqual(stuck.open, ['orchestrator.termination_failed']);
    kill.mock.restore();
    Object.assign(child, { exitCode: 1 });
    child.emit('close', 1);
    await waitUntil(async () => {
      const { open } = await alerts();
      return open.length === 0;
    });
    const { over } = await alerts();
    assert.deepEqual(over, ['The old session ended']);
  });

  it('ends the alert about an unknown session with the first clear answer', async () => {
    const { orchestrator, tmux } = h;
    await orchestrator.tick();
    const { probe } = tmux;
    tmux.probe = async () => ({ state: 'unknown' });
    await orchestrator.tick();
    await tick(3 * MIN);
    const unknown = await alerts();
    assert.deepEqual(unknown.open, ['orchestrator.probe_indeterminate']);
    tmux.probe = probe;
    await tick(MIN);
    const { open, over } = await alerts();
    assert.deepEqual(open, []);
    assert.deepEqual(over, ['Session state is known again']);
  });

  /**
   * Sends an approval whose delivery nobody can confirm.
   *
   * @returns {Promise<string>}
   */
  const loseApproval = async () => {
    const claude = fixture('claude-idle-status-line');
    await h.orchestrator.tick();
    h.provider.paneHints = createClaudeAdapter().paneHints;
    h.tmux.state.pane = claude;
    h.orchestrator.runtime.decidedApprovals.set('A777', {
      ref: 'A777',
      state: 'approved',
      summary: '',
    });
    const send = h.tmux.sendKeys;
    h.tmux.sendKeys = async (...keys) => {
      await send(...keys);
      h.tmux.state.pane = h.tmux.state.pane.replace('⏺ Done\n\n', '');
    };
    await h.orchestrator.tick();
    h.tmux.sendKeys = send;
    await tick(130_000);
    const { open } = await alerts();
    assert.deepEqual(open, ['orchestrator.delivery_uncertain']);
    return claude;
  };

  it('keeps an uncertain delivery open while it is withheld', async () => {
    const idle = await loseApproval();
    const { runtime, tmuxDriver } = h.orchestrator;
    h.tmux.state.pane = fixture('claude-working-spinner');
    await tick();
    const busy = await h.orchestrator.status();
    assert.equal(busy.state, 'working');
    h.tmux.state.pane = idle;
    for (let i = 0; i < 30; i++) {
      await tick(MIN);
    }
    assert.ok(runtime.decidedApprovals.has('A777'));
    assert.ok(tmuxDriver.unconfirmed.has('A777'));
    const later = await alerts();
    assert.deepEqual(later.open, ['orchestrator.delivery_uncertain']);
    await h.orchestrator.restart({ by: 'admin' });
    const restarted = await alerts();
    assert.deepEqual(restarted, { open: [], over: ['New session started'] });
  });

  it('ends an uncertain delivery once what it carried no longer waits', async () => {
    const idle = await loseApproval();
    h.tmux.state.pane = idle;
    h.orchestrator.runtime.decidedApprovals.delete('A777');
    await tick();
    const { open, over } = await alerts();
    assert.deepEqual(open, []);
    assert.deepEqual(over, ['No longer waiting']);
  });
});
