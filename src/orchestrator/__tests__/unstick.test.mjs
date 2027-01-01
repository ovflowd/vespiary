import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createTmux } from '../tmux/client.mjs';
import { MIN, request, useDeliveryHarness } from './delivery-fixture.mjs';
import { advanceThenTick } from './delivery-helpers.mjs';
import { wrappedComposer } from './fixtures/wrapped-composer.mjs';

/** @import { Harness } from './delivery-fixture.mjs' */

const HALF_MIN = MIN / 2;

/**
 * @param {Harness} h - Test controller
 * @returns {Promise<{kind: string, text: string}[]>} Its open blocked alerts
 */
const blockedAlerts = async h => {
  const rows = await h.store.all(
    "SELECT data FROM events WHERE type = 'alert' AND alert_closed_at IS NULL"
  );
  return rows
    .map(row => JSON.parse(String(row.data)))
    .filter(data => data.kind === 'orchestrator.blocked');
};

/** @param {Harness} h - Test controller with no blocked alert left open */
const assertUnblocked = async h => {
  const alerts = await blockedAlerts(h);
  assert.deepEqual(alerts, []);
};

/**
 * @param {Harness} h - Test controller
 * @param {number} minutes - How long to watch
 * @returns {Promise<void>}
 */
const watch = (h, minutes) => advanceThenTick(h, minutes * 2, HALF_MIN);

/**
 * A nudge whose Enter the CLI lost.
 * @param {Harness} h - Test controller
 * @returns {Promise<ReturnType<typeof wrappedComposer>>} Its input box
 */
const loseNudge = async h => {
  const composer = wrappedComposer(h.tmux);
  composer.takes.Enter = false;
  await request(h);
  await h.orchestrator.tick();
  assert.match(composer.box, /^Resume your loop/u);
  composer.takes.Enter = true;
  return composer;
};

describe('own unsent text', () => {
  /** @type {Harness} */
  let h;
  useDeliveryHarness(harness => {
    h = harness;
  });

  it('deletes every row of a wrapped nudge before sending it again', async () => {
    const composer = await loseNudge(h);
    await watch(h, 1.5);
    assert.ok(composer.count('C-u') > 1);
    assert.equal(composer.box, '');
    assert.equal(composer.submitted.length, 1);
    assert.match(composer.submitted[0], /^Resume your loop.*\(automatic/u);
  });

  it('recovers a nudge redrawn at another width', async () => {
    const composer = await loseNudge(h);
    composer.width = 90;
    composer.draw();
    await watch(h, 5);
    assert.equal(composer.box, '');
    assert.equal(composer.submitted.length, 1);
    await assertUnblocked(h);
  });

  it('sends the message of a person again instead of deleting it', async () => {
    const composer = wrappedComposer(h.tmux);
    composer.takes.Enter = false;
    const text = 'please look at the failing release job before anything else';
    await assert.rejects(
      h.orchestrator.nudge({ by: 'admin', text }),
      /Delivery uncertain/u
    );
    composer.takes.Enter = true;
    composer.width = 30;
    composer.draw();
    await watch(h, 8);
    assert.equal(composer.count('C-u'), 0);
    assert.equal(composer.submitted.length, 1);
    assert.ok(composer.submitted[0].endsWith(text));
  });

  it('types an administrator message again when only its start is left', async () => {
    const composer = wrappedComposer(h.tmux);
    composer.takes.Enter = false;
    const text = 'please look at the failing release job before anything else';
    await assert.rejects(
      h.orchestrator.nudge({ by: 'admin', text }),
      /Delivery uncertain/u
    );
    composer.takes.Enter = true;
    composer.set(composer.box.slice(0, -20));
    await watch(h, 8);
    assert.equal(composer.submitted.length, 1);
    assert.ok(composer.submitted[0].endsWith(text));
  });

  it('never touches text a person added to it', async () => {
    const composer = await loseNudge(h);
    const draft = `${composer.box} and also wait for me`;
    composer.set(draft);
    const keys = h.tmux.typed.length;
    await watch(h, 40);
    assert.equal(h.tmux.typed.length, keys);
    assert.equal(composer.box, draft);
    const alerts = await blockedAlerts(h);
    const [alert, ...more] = alerts;
    assert.equal(more.length, 0);
    assert.match(alert.text, /cannot prove it typed.*send or delete/u);
    composer.set('');
    await watch(h, 1);
    await assertUnblocked(h);
  });

  it('leaves its own text alone once the box was seen empty', async () => {
    const composer = await loseNudge(h);
    const nudge = composer.box;
    await watch(h, 5);
    const keys = h.tmux.typed.length;
    h.orchestrator.runtime.guard.deliveredAt = {};
    composer.set('');
    const open = await h.services.requests.unanswered(0);
    const [{ id }] = open;
    await h.services.requests.close(id, { by: 'test' });
    await watch(h, 3);
    composer.set(nudge);
    await watch(h, 8);
    assert.equal(h.tmux.typed.length, keys);
    assert.equal(composer.box, nudge);
  });

  it('waits while a person types in an attached terminal', async () => {
    const composer = await loseNudge(h);
    composer.width = 90;
    composer.draw();
    h.tmux.clientIdleMs = async () => 1000;
    const keys = h.tmux.typed.length;
    await watch(h, 20);
    assert.equal(h.tmux.typed.length, keys);
    await assertUnblocked(h);
    h.tmux.clientIdleMs = async () => 10 * MIN;
    await watch(h, 3);
    assert.equal(composer.submitted.length, 1);
  });

  for (const attached of [false, true]) {
    it(`${attached ? 'does not restart with a terminal attached' : 'restarts as a last resort'} when no key works`, async () => {
      const composer = await loseNudge(h);
      composer.takes = { Enter: false, 'C-u': false };
      composer.width = 90;
      composer.draw();
      if (attached) {
        h.tmux.clientIdleMs = async () => 60 * MIN;
      }
      await watch(h, 7);
      const alerts = await blockedAlerts(h);
      const [alert] = alerts;
      assert.match(alert.text, /text Vespiary typed stays in its prompt/u);
      assert.equal(h.tmux.sessions.length, 1);
      await watch(h, 10);
      assert.equal(h.tmux.sessions.length, attached ? 1 : 2);
      if (!attached) {
        await assertUnblocked(h);
      }
    });
  }

  it('reports a screen without a prompt and ends the alert', async () => {
    const ready = h.tmux.state.pane;
    h.tmux.state.pane = 'Claude\n\nsomething nobody has seen before\n';
    await watch(h, 4);
    await assertUnblocked(h);
    await watch(h, 3);
    const alerts = await blockedAlerts(h);
    const [alert] = alerts;
    assert.match(alert.text, /no input prompt.*restart/u);
    h.tmux.state.pane = ready;
    await watch(h, 1);
    await assertUnblocked(h);
  });

  it('reports a busy screen that no longer changes', async () => {
    h.tmux.state.pane = 'Claude\n\nesc to interrupt\n> \n';
    await watch(h, 7);
    const alerts = await blockedAlerts(h);
    const [alert] = alerts;
    assert.match(alert.text, /looks busy/u);
  });
});

it('reads how long ago an attached terminal typed', async () => {
  let clients = '';
  const tmux = createTmux({ run: async () => clients, session: 's' });
  const detached = await tmux.clientIdleMs?.();
  assert.equal(detached, null);
  clients = `${Math.floor(Date.now() / 1000) - 600}\n100\n`;
  const idle = await tmux.clientIdleMs?.();
  assert.ok(idle !== undefined && idle !== null);
  assert.ok(idle >= 600_000 && idle < 700_000);
});
