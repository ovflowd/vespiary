import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { TEST_NODE_ID } from '#test/constants.mjs';
import { createTestServices } from '#test/services.mjs';

import { refuseCodexOffWhileLive } from '../settings-guard.mjs';

/** @import { TestServices } from '#test/types.d.ts' */

describe('turning Codex runners off', () => {
  /** @type {TestServices} */
  let t;
  /** @type {any} */
  let pool;

  beforeEach(async () => {
    t = await createTestServices();
    await t.services.nodes.register({
      id: TEST_NODE_ID,
      name: 'test',
      role: 'standalone',
      version: '0.0.0',
    });
    await t.services.settings.update('runners', { codex: { enabled: true } });
    pool = await t.services.runners.addPool({
      node: TEST_NODE_ID,
      kind: 'codex',
      name: 'codex',
      instances: 2,
    });
  });

  afterEach(async () => {
    await t.cleanup();
  });

  /**
   * Records the instances' states as the reconciler would.
   *
   * @param {string[]} states - Instance 1's and 2's states
   * @returns {Promise<void>}
   */
  const record = states =>
    t.services.runners.recordStatus(
      pool.id,
      { state: 'running', busy: 0 },
      states.map((state, index) => ({ n: index + 1, status: { state } }))
    );

  it('asks for force while an instance runs', async () => {
    await record(['running', 'stopped']);

    await assert.rejects(
      refuseCodexOffWhileLive(t.services, {
        section: 'runners',
        value: { codex: { enabled: false } },
        replace: false,
        force: false,
      }),
      error => {
        const details = /** @type {any} */ (error).details;

        assert.equal(/** @type {any} */ (error).code, 'E_CONFLICT');
        assert.deepEqual(details, { live: 1, confirm: 'force' });
        assert.match(String(error), /turns running on 1 of them end/);

        return true;
      }
    );
    await assert.rejects(
      refuseCodexOffWhileLive(t.services, {
        section: 'runners',
        value: {},
        replace: true,
        force: false,
      }),
      /stops every Codex instance/,
      'a reset falls back to off'
    );
  });

  it('lets through a forced write, other sections and idle instances', async () => {
    await record(['degraded', 'starting']);

    for (const write of [
      { value: { codex: { enabled: false } }, replace: false, force: true },
      { value: { pollSec: 20 }, replace: false, force: false },
      { value: { codex: { enabled: true } }, replace: true, force: false },
    ]) {
      await refuseCodexOffWhileLive(t.services, {
        section: 'runners',
        ...write,
      });
    }

    await refuseCodexOffWhileLive(t.services, {
      section: 'swarm',
      value: {},
      replace: true,
      force: false,
    });
    await record(['stopped', 'disabled']);
    await refuseCodexOffWhileLive(t.services, {
      section: 'runners',
      value: { codex: { enabled: false } },
      replace: false,
      force: false,
    });
  });
});
