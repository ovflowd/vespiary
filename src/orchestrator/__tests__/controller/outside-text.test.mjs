import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
  noteOutsideRead,
  sessionMayHoldOutside,
} from '#services/issues/outside-session.mjs';
import { waitUntil } from '#test/wait.mjs';

import { createHarness } from '../fixtures/fakes.mjs';
import { MIN, idle } from './helpers.mjs';

/** @import { Harness } from './helpers.mjs' */

const ADMIN = { by: 'user:admin' };
const BUSY = 'working\n* Thinking (esc to interrupt)\n';

/** @type {Harness} */
let h;

/** @returns {Promise<void>} The running session reads outside issue text */
const read = async () => {
  await noteOutsideRead(h.services.kv.set, 'main', h.clock.now());
  h.clock.advance(MIN);
};

/** @returns {Promise<boolean>} Whether what it queues now is held for that */
const held = () => sessionMayHoldOutside(h.services.kv.get, 'main');

/** @returns {Promise<void>} */
const restart = async () => {
  h.clock.advance(MIN);
  await h.orchestrator.restart(ADMIN);
};

/** @returns {(boolean | undefined)[]} Which starts continued a conversation */
const resumed = () =>
  h.tmux.sessions.map(session => session.argv.includes('--continue'));

beforeEach(async () => {
  h = await createHarness();
  await h.orchestrator.start();
});
afterEach(async () => {
  await h.close();
});

describe('a terminal session that read outside issue text', () => {
  beforeEach(async () => {
    await h.orchestrator.tick();
  });

  it('continues its conversation when it read none', async () => {
    await restart();

    const kept = await held();

    assert.deepEqual(resumed(), [false, true]);
    assert.equal(kept, false);
  });

  it('is held until a restart, which begins a new conversation', async () => {
    await read();
    const before = await held();

    await restart();
    const after = await held();

    assert.deepEqual([before, after], [true, false]);
    assert.deepEqual(resumed(), [false, false]);
  });

  it('stays held over a daemon restart that adopts it', async () => {
    await read();

    await h.orchestrator.stop();
    await h.orchestrator.start();
    await h.orchestrator.tick();

    const kept = await held();
    assert.equal(h.tmux.sessions.length, 1);
    assert.equal(kept, true);
  });

  it('continues no conversation before the new one is seen at work', async () => {
    await read();
    await restart();
    // Such as on a sign-in screen, where the CLI has saved nothing yet.
    await restart();
    h.tmux.state.pane = BUSY;
    await h.orchestrator.tick();

    await restart();

    const kept = await held();
    assert.deepEqual(resumed(), [false, false, false, true]);
    assert.equal(kept, false);
  });
});

/** @returns {string | undefined} The conversation the last turn resumed */
const resumedId = () => h.provider.turns.at(-1)?.sessionId;

/**
 * Restarts and lets the first turn of the new session end.
 *
 * @returns {Promise<void>}
 */
const restartHeadless = async () => {
  const turns = h.provider.turns.length;
  await restart();
  await waitUntil(() => h.provider.turns.length > turns, { what: 'a turn' });
  await idle(h);
};

describe('headless turns that read outside issue text', () => {
  beforeEach(async () => {
    await h.services.settings.update('orchestrator', { mode: 'headless' });
    await h.orchestrator.tick();
    await idle(h);
  });

  it('resume their conversation on a restart when they read none', async () => {
    await restartHeadless();

    assert.equal(resumedId(), 'sess-new');
  });

  it('are held until a restart, which begins a new conversation', async () => {
    await read();
    const before = await held();

    await restartHeadless();
    const after = await held();

    assert.deepEqual([before, after], [true, false]);
    assert.equal(resumedId(), undefined);
  });
});
