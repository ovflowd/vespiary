import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  jobCapacity,
  jobCapacityText,
  jobTotal,
  viewedJobCapacity,
} from '../capacity.mjs';

/** @import { NodeInfo } from '#services/types.d.ts' */

/**
 * A node row with what the capacity reads.
 *
 * @param {Partial<NodeInfo>} fields - The fields that differ
 * @returns {NodeInfo} The row
 */
const row = fields =>
  /** @type {NodeInfo} */ ({
    role: 'satellite',
    capacity: null,
    capabilities: ['agents'],
    stats: {},
    ...fields,
  });

/**
 * A capacity's text, from the fields that differ.
 *
 * @param {any} fields - The fields
 * @returns {string} The text
 */
const text = (/** @type {any} */ fields) =>
  jobCapacityText({
    node: null,
    settings: 3,
    runnerSlots: 0,
    ...fields,
  });

describe('job capacity', () => {
  it('takes cluster.capacity over swarm.maxConcurrentJobs, less runner slots', () => {
    assert.deepEqual(
      jobCapacity({ agents: true, node: 2, settings: 3, runnerSlots: 1 }),
      { limit: 1, source: 'node', node: 2, settings: 3, runnerSlots: 1 }
    );
    const settings = jobCapacity({ agents: true, node: null, settings: 3 });
    assert.equal(settings.limit, 3);
    assert.equal(settings.source, 'settings');
    assert.equal(jobTotal(settings), 3);
    const none = jobCapacity({ agents: false, node: 2, settings: 3 });
    assert.equal(none.limit, 0);
    assert.equal(jobTotal(none), 0);
    const full = jobCapacity({
      agents: true,
      node: 1,
      settings: 3,
      runnerSlots: 2,
    });
    assert.equal(full.limit, 0, 'never below 0');
  });

  it("takes a satellite's own report, and without one knows only its cluster.capacity", () => {
    const reported = {
      limit: 4,
      source: 'settings',
      node: null,
      settings: 4,
      runnerSlots: 0,
    };
    const unknown = { settings: null, runnerSlots: 0 };
    assert.deepEqual(
      viewedJobCapacity(row({ stats: { jobCapacity: reported } }), unknown),
      reported
    );
    const older = viewedJobCapacity(row({}), unknown);
    assert.equal(older.limit, null);
    assert.equal(jobCapacityText(older), '? (its own swarm.maxConcurrentJobs)');
    assert.equal(viewedJobCapacity(row({ capacity: 2 }), unknown).limit, 2);
    const garbled = viewedJobCapacity(
      row({ capacity: 2, stats: { jobCapacity: { limit: 'lots' } } }),
      unknown
    );
    assert.equal(garbled.limit, 2, 'a report that does not parse is ignored');
    // A node that shares these settings is computed here, whatever it says.
    const member = viewedJobCapacity(
      row({ role: 'member', stats: { jobCapacity: reported } }),
      { settings: 3, runnerSlots: 1 }
    );
    assert.equal(member.limit, 2);
  });

  it("takes the row's capabilities over a satellite's report", () => {
    // An admin switched agents off here; the satellite has not reported since.
    const stale = viewedJobCapacity(
      row({
        capabilities: ['files'],
        stats: {
          jobCapacity: {
            limit: 2,
            source: 'node',
            node: 2,
            settings: 3,
            runnerSlots: 0,
          },
        },
      }),
      { settings: null, runnerSlots: 0 }
    );
    assert.equal(stale.limit, 0);
    assert.equal(stale.source, 'capabilities');
  });

  it("reads a newer satellite's report with fields this version lacks", () => {
    const reported = {
      limit: 2,
      source: 'node',
      node: 2,
      settings: 3,
      runnerSlots: 0,
      reserved: 1,
    };
    const viewed = viewedJobCapacity(
      row({ stats: { jobCapacity: reported } }),
      {
        settings: null,
        runnerSlots: 0,
      }
    );
    assert.equal(viewed.limit, 2);
    assert.equal(viewed.source, 'node');
  });

  it('says where the limit comes from', () => {
    assert.equal(
      text({ limit: 2, source: 'node', node: 2 }),
      '2 (cluster.capacity)'
    );
    assert.equal(
      text({ limit: 3, source: 'settings' }),
      '3 (swarm.maxConcurrentJobs)'
    );
    assert.equal(
      text({ limit: 1, source: 'node', node: 2, runnerSlots: 1 }),
      '1 (cluster.capacity 2, less 1 runner slot)'
    );
    assert.equal(
      text({ limit: 0, source: 'capabilities' }),
      '0 (no agents capability)'
    );
    assert.equal(
      text({ limit: 0, source: 'settings', settings: 0 }),
      '0 (swarm.maxConcurrentJobs, paused)'
    );
  });
});
