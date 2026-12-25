import { afterEach, beforeEach } from 'node:test';

import { waitUntil } from '#test/wait.mjs';

import { createHarness } from './fixtures/fakes.mjs';
import { paneFixture as fixture } from './fixtures/pane-fixture.mjs';

/** @typedef {Awaited<ReturnType<typeof createHarness>>} Harness */

const MIN = 60_000;
const claude = fixture('claude-idle-status-line').replace(
  '5h 5% · week 26%',
  '5h 7% · week 1%'
);

/** @param {Harness} h - Test controller */
const request = h =>
  h.services.requests.post({
    source: 'cli',
    text: 'status?',
    fromLabel: 'owner',
  });

/** @param {Harness} h - Test controller */
const finishTurn = h =>
  waitUntil(() => !h.orchestrator.headless.running, {
    what: 'turn completion',
  });

/** @param {Harness} h - Test controller */
const enters = h =>
  h.tmux.typed.filter(key => Array.isArray(key) && key[0] === 'Enter').length;

/** @param {Harness} h - Test controller @param {string} kind - Alert kind */
const alerts = (h, kind) =>
  h.recorded.filter(event => event.type === 'alert' && event.data.kind === kind)
    .length;

/** @param {Harness} h - Test controller @param {string} ref - Approval reference */
const decide = (h, ref) =>
  h.orchestrator.runtime.decidedApprovals.set(ref, {
    ref,
    state: 'approved',
    summary: '',
  });

/**
 * Set up an idle pane for each test in the calling suite.
 * @param {(harness: Harness) => void} setHarness - Sets the suite's harness
 */
const usePaneHarness = setHarness => {
  /** @type {Harness} */
  let h;
  beforeEach(async () => {
    h = await createHarness();
    await h.orchestrator.start();
    await h.orchestrator.tick();
    setHarness(h);
  });
  afterEach(async () => {
    await h.close();
  });
};

export {
  MIN,
  alerts,
  claude,
  decide,
  enters,
  finishTurn,
  request,
  usePaneHarness,
};
