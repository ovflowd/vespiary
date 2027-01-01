import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  alerts,
  decide,
  MIN,
  useDeliveryHarness,
} from './delivery-fixture.mjs';
import { advanceThenTick } from './delivery-helpers.mjs';
import { wrappedComposer } from './fixtures/wrapped-composer.mjs';

/** @import { Harness } from './delivery-fixture.mjs' */

const TEXT = 'please look at the failing release job before anything else';

/**
 * @param {Harness} h - Test controller
 * @param {number} minutes - How long to watch
 * @returns {Promise<void>}
 */
const watch = (h, minutes) => advanceThenTick(h, minutes * 2, MIN / 2);

/**
 * @param {Harness} h - Test controller
 * @returns {Promise<void>} Once the nudge was refused as unconfirmed
 */
const uncertainNudge = h =>
  assert.rejects(
    h.orchestrator.nudge({ by: 'admin', text: TEXT }),
    /Delivery uncertain/u
  );

describe('what unsticking must not do', () => {
  /** @type {Harness} */
  let h;
  useDeliveryHarness(harness => {
    h = harness;
  });

  it('does not restart over a few words that only start like its own', async () => {
    const composer = wrappedComposer(h.tmux);
    composer.takes = { Enter: false, 'C-u': false };
    await uncertainNudge(h);
    await watch(h, 8);
    const draft = composer.box.slice(0, 12);
    composer.set(draft);
    await watch(h, 30);
    assert.equal(h.tmux.sessions.length, 1);
    assert.equal(composer.box, draft);
  });

  it('does not restart while the session still spends tokens', async () => {
    const composer = wrappedComposer(h.tmux);
    composer.takes = { Enter: false, 'C-u': false };
    await uncertainNudge(h);
    // Background agents work while the prompt looks idle.
    h.orchestrator.tmuxDriver.usage.collect = async () => true;
    await watch(h, 40);
    assert.equal(h.tmux.sessions.length, 1);
    h.orchestrator.tmuxDriver.usage.collect = async () => false;
    await watch(h, 20);
    assert.equal(h.tmux.sessions.length, 2);
  });

  it('knows its text again when an earlier copy is in the transcript', async () => {
    const composer = wrappedComposer(h.tmux);
    await h.orchestrator.nudge({ by: 'admin', text: TEXT });
    assert.equal(composer.submitted.length, 1);
    const type = h.tmux.sendLine;
    // The box is redrawn late: the first looks still show it empty.
    h.tmux.sendLine = async text => {
      h.tmux.typed.push(text);
      composer.box = text;
    };
    await uncertainNudge(h);
    h.tmux.sendLine = type;
    await h.orchestrator.tick();
    composer.draw();
    await watch(h, 8);
    assert.equal(composer.box, '');
    assert.equal(composer.submitted.length, 2);
  });

  it('does not type a message again that a late Enter submitted', async () => {
    const composer = wrappedComposer(h.tmux);
    composer.takes.Enter = false;
    await uncertainNudge(h);
    const press = h.tmux.sendKeys;
    let late = true;
    // A lagging CLI takes an earlier Enter just before the first Ctrl-U.
    h.tmux.sendKeys = async (...keys) => {
      if (late && keys[0] === 'C-u') {
        late = false;
        composer.takes.Enter = true;
        await press('Enter');
      }
      await press(...keys);
    };
    await watch(h, 20);
    assert.equal(late, false);
    assert.equal(composer.submitted.length, 1);
  });

  it('offers a decision again once its unsent text is deleted', async () => {
    const composer = wrappedComposer(h.tmux);
    composer.takes.Enter = false;
    decide(h, 'A777');
    const { orchestrator } = h;
    await orchestrator.runtime.serial(() =>
      orchestrator.tmuxDriver.typeLine(`Decision A777: ${TEXT}`, {
        kind: 'direct',
        approvalRefs: ['A777'],
      })
    );
    await watch(h, 1);
    assert.ok(orchestrator.tmuxDriver.unconfirmed.has('A777'));
    composer.takes.Enter = true;
    await watch(h, 6);
    assert.ok(composer.submitted.some(line => line.includes('A777')));
  });

  it('reports again that a stopped and started orchestrator is blocked', async () => {
    const stuck = 'Claude\n\nsomething nobody has seen before\n';
    h.tmux.state.pane = stuck;
    await watch(h, 7);
    assert.equal(alerts(h, 'orchestrator.blocked'), 1);
    await h.orchestrator.stopSession({ by: 'admin' });
    await watch(h, 1);
    await h.orchestrator.startSession({ by: 'admin' });
    h.tmux.state.pane = stuck;
    await watch(h, 7);
    assert.equal(alerts(h, 'orchestrator.blocked'), 2);
  });
});
