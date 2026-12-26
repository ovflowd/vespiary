import { afterEach, beforeEach } from 'node:test';

import { waitUntil } from '#test/wait.mjs';

import { createHarness } from './fixtures/fakes.mjs';
import { paneFixture as fixture } from './fixtures/pane-fixture.mjs';

/** @import { DecidedApproval } from '../types.d.ts' */
/** @import { HumanRequest } from '#services/request-types.d.ts' */

/** @typedef {Awaited<ReturnType<typeof createHarness>>} Harness */

const MIN = 60_000;
const claude = fixture('claude-idle-status-line').replace(
  '5h 5% · week 26%',
  '5h 7% · week 1%'
);

/**
 * @param {Harness} h - Test controller
 * @returns {Promise<HumanRequest>}
 */
const request = h =>
  h.services.requests.post({
    source: 'cli',
    text: 'status?',
    fromLabel: 'owner',
  });

/**
 * @param {Harness} h - Test controller
 * @returns {Promise<void>}
 */
const finishTurn = h =>
  waitUntil(() => !h.orchestrator.headless.running, {
    what: 'turn completion',
  });

/**
 * @param {Harness} h - Test controller
 * @returns {number}
 */
const enters = h =>
  h.tmux.typed.filter(key => Array.isArray(key) && key[0] === 'Enter').length;

/**
 * @param {Harness} h - Test controller
 * @param {string} kind - Alert kind
 * @returns {number}
 */
const alerts = (h, kind) =>
  h.recorded.filter(event => event.type === 'alert' && event.data.kind === kind)
    .length;

/**
 * @param {Harness} h - Test controller
 * @param {string} ref - Approval reference
 * @returns {Map<string, DecidedApproval>}
 */
const decide = (h, ref) =>
  h.orchestrator.runtime.decidedApprovals.set(ref, {
    ref,
    state: 'approved',
    summary: '',
  });

/**
 * Starts fresh delivery state for each test in the calling suite.
 * @param {(harness: Harness) => void} setHarness - Sets the suite's harness
 * @param {boolean} [headless] - Run and settle an initial headless turn
 */
const useDeliveryHarness = (setHarness, headless = false) => {
  /** @type {Harness} */
  let h;
  beforeEach(async () => {
    h = await createHarness();
    if (headless) {
      await h.services.settings.update('orchestrator', { mode: 'headless' });
    }
    await h.orchestrator.start();
    await h.orchestrator.tick();
    if (headless) {
      await finishTurn(h);
    }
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
  useDeliveryHarness,
};
