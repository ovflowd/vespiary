import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { isProcessAlive } from '#core/proc.mjs';
import { waitUntil } from '#test/wait.mjs';

import { KILL_GRACE_MS, OUTPUT_GRACE_MS } from '../../constants.mjs';
import {
  createFakeProvider,
  createHarness,
  HEADLESS_SCRIPT,
} from '../fixtures/fakes.mjs';
import { cliWithCommand, commandPid } from '../fixtures/leftover.mjs';
import { MIN, alertsOf, idle } from './helpers.mjs';

/** @import { Harness } from './helpers.mjs' */
/** @import { TestContext } from 'node:test' */

describe('orchestrator controller (headless mode)', () => {
  /** @type {Harness} */
  let h;
  beforeEach(async () => {
    h = await createHarness({
      provider: createFakeProvider({ interactive: false }),
    });
    await h.services.settings.update('orchestrator', { mode: 'headless' });
    await h.orchestrator.start();
  });
  afterEach(async () => {
    await h.close();
  });

  it('alerts once per turn that runs for 20 min, and the status shows when it started', async () => {
    await h.close();
    h = await createHarness({
      provider: createFakeProvider({
        interactive: false,
        headlessScript: 'setTimeout(() => {}, 30_000)',
      }),
    });
    await h.services.settings.update('orchestrator', { mode: 'headless' });
    await h.orchestrator.start();
    const kind = 'orchestrator.blocked';
    for (const turn of [1, 2]) {
      const startedAt = h.clock.now();
      if (turn === 1) {
        await h.orchestrator.tick();
      } else {
        await h.orchestrator.restart({ by: 'admin' });
      }
      await waitUntil(() => h.provider.turns.length === turn, {
        what: 'the turn',
      });
      h.clock.advance(20 * MIN - 1);
      await h.orchestrator.tick();
      assert.equal(alertsOf(h, kind).length, turn - 1);
      h.clock.advance(1);
      await h.orchestrator.tick();
      h.clock.advance(20 * MIN);
      await h.orchestrator.tick();
      assert.equal(alertsOf(h, kind).length, turn);
      const status = await h.orchestrator.status();
      assert.equal(status.turnStartedAt, startedAt);
      assert.equal(status.busy, true, 'the turn is not stopped');
    }
    assert.match(
      String(alertsOf(h, kind)[0]?.data.text),
      /main.* running for 20 min/
    );
    /** @returns {Promise<number>} How many of these alerts still ask */
    const open = async () => {
      const alerts = await h.services.eventsLog.recent({ alerts: 'open' });
      return alerts.filter(e => e.data.kind === kind).length;
    };
    const during = await open();
    assert.equal(during, 1, 'only the one about the running turn');
    await h.orchestrator.stopSession({ by: 'admin' });
    const status = await h.orchestrator.status();
    assert.equal(status.turnStartedAt, undefined);
    await waitUntil(
      async () => {
        const left = await open();
        return left === 0;
      },
      { what: 'the alert to end with the turn' }
    );
  });

  it('alerts about a long turn even when its provider was disabled meanwhile', async () => {
    await h.close();
    h = await createHarness({
      provider: createFakeProvider({
        interactive: false,
        headlessScript: 'setTimeout(() => {}, 30_000)',
      }),
    });
    await h.services.settings.update('orchestrator', { mode: 'headless' });
    await h.orchestrator.start();
    await h.orchestrator.tick();
    await waitUntil(() => h.provider.turns.length === 1, { what: 'the turn' });
    await h.services.settings.update('providers', {
      claude: { enabled: false },
    });
    h.clock.advance(20 * MIN);
    await h.orchestrator.tick();
    await h.orchestrator.tick();
    assert.equal(h.orchestrator.headless.running, true);
    assert.equal(alertsOf(h, 'orchestrator.blocked').length, 1);
    const status = await h.orchestrator.status();
    assert.equal(status.busy, true);
  });

  /**
   * Starts a turn whose CLI started a command that ignores SIGTERM.
   *
   * @param {TestContext} t
   * @param {Parameters<typeof cliWithCommand>[0]} [options]
   * @returns {Promise<{ pid: any; exited: Promise<any>; }>} The started command's process id and the turn's exit.
   */
  const startCommand = async (t, options) => {
    const exited = Promise.withResolvers();
    const started = Promise.withResolvers();
    const { headless } = h.orchestrator;
    headless.spawn = (command, _args, spawnOptions) => {
      headless.spawn = (_command, _script, later) =>
        spawn(command, ['-e', HEADLESS_SCRIPT], later);
      const child = spawn(
        command,
        ['-e', cliWithCommand(options)],
        spawnOptions
      );
      child.once('exit', exited.resolve);
      started.resolve(commandPid(child));
      return child;
    };
    await h.orchestrator.tick();
    const pid = await started.promise;
    t.after(async () => {
      const alive = await isProcessAlive(pid, null);
      if (alive) {
        process.kill(pid, 'SIGKILL');
      }
    });
    t.mock.timers.enable({ apis: ['setTimeout'] });

    return { pid, exited: exited.promise };
  };

  it(
    'ends a running turn and its commands when the daemon shuts down',
    { timeout: 15_000 },
    async t => {
      const { pid, exited } = await startCommand(t);
      const stopped = h.orchestrator.stop();
      await exited;
      t.mock.timers.tick(KILL_GRACE_MS);
      await stopped;
      const alive = await isProcessAlive(pid, null);
      assert.equal(alive, false);
      assert.equal(h.orchestrator.headless.running, false);
      assert.equal(alertsOf(h, 'orchestrator.probe_indeterminate').length, 0);
    }
  );

  it(
    'alerts and goes on when a stopped turn leaves its output held open',
    { timeout: 15_000 },
    async t => {
      const { exited } = await startCommand(t, {
        output: 'inherit',
        detached: true,
      });
      const restarted = h.orchestrator.restart({ by: 'admin' });
      await exited;
      t.mock.timers.tick(KILL_GRACE_MS);
      t.mock.timers.tick(OUTPUT_GRACE_MS);
      await restarted;
      t.mock.timers.reset();
      const alerts = alertsOf(h, 'orchestrator.probe_indeterminate');
      assert.equal(alerts.length, 1);
      assert.match(
        String(alerts[0]?.data.text),
        /old session not confirmed dead since \d\d:\d\d UTC/
      );
      await waitUntil(
        async () => {
          const status = await h.orchestrator.status();
          return status.state === 'idle' && status.error === null;
        },
        { what: 'the next turn to succeed' }
      );
      assert.equal(h.provider.turns.length, 2);
    }
  );

  it(
    'logs a command left by a turn that ended by itself, without an alert',
    { timeout: 15_000 },
    async t => {
      const warn = t.mock.method(h.orchestrator.runtime.log, 'warn');
      const { exited } = await startCommand(t, {
        output: 'inherit',
        exits: true,
      });
      await exited;
      t.mock.timers.tick(OUTPUT_GRACE_MS);
      await idle(h);
      const status = await h.orchestrator.status();
      assert.equal(status.state, 'idle');
      assert.equal(status.lastTurn?.error, null);
      assert.equal(alertsOf(h, 'orchestrator.probe_indeterminate').length, 0);
      assert.deepEqual(
        warn.mock.calls.map(call => call.arguments),
        [['a command held the output of an ended headless turn']]
      );
    }
  );
});
