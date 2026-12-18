import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { jobCapacityText } from '#executor/capacity.mjs';

import { capacityLabel, cpuScale } from '../node-stats.mjs';

/**
 * A node whose server reports the limit it applies.
 *
 * @param {{ node?: number | null } & Record<string, unknown>} jobCapacity -
 * Its `jobCapacity`
 */
const node = jobCapacity => ({
  capacity: jobCapacity.node ?? null,
  jobCapacity: { node: null, settings: 3, runnerSlots: 0, ...jobCapacity },
});

describe('capacityLabel', () => {
  const cases = [
    { limit: 2, source: 'node', node: 2 },
    { limit: 3, source: 'settings' },
    { limit: 1, source: 'settings', runnerSlots: 2 },
    { limit: 1, source: 'node', node: 2, runnerSlots: 1 },
    { limit: null, source: 'settings', settings: null },
    { limit: 0, source: 'node', node: 0 },
    { limit: 0, source: 'capabilities' },
    { limit: 0, source: 'settings', settings: 0 },
  ];

  it('shows the limit that applies and where it comes from', () => {
    assert.equal(
      capacityLabel(node({ limit: 2, source: 'node', node: 2 })),
      '2 (cluster.capacity)'
    );
    assert.equal(
      capacityLabel(node({ limit: 1, source: 'settings', runnerSlots: 2 })),
      '1 (swarm.maxConcurrentJobs 3, less 2 runner slots)'
    );
    assert.equal(
      capacityLabel(node({ limit: 0, source: 'settings', settings: 0 })),
      '0 (swarm.maxConcurrentJobs, paused)'
    );
  });

  it('reads exactly as vespiary nodes ls and doctor do', () => {
    for (const fields of cases) {
      const viewed = node(fields);
      assert.equal(
        capacityLabel(viewed),
        jobCapacityText(/** @type {any} */ (viewed.jobCapacity)),
        JSON.stringify(fields)
      );
    }
  });

  it('reads an older server, which reports only the configured capacity', () => {
    assert.equal(capacityLabel({ capacity: 0 }), '0, runs no jobs');
    assert.equal(capacityLabel({ capacity: 2 }), '2');
    assert.equal(capacityLabel({ capacity: null }), 'settings default');
    assert.equal(capacityLabel({}), 'settings default');
  });
});

describe('cpuScale', () => {
  it('keeps an idle node readable on a 10 % scale', () => {
    assert.deepEqual(cpuScale([0.3, 1.4, null, 4.2]), {
      peak: 4.2,
      ceiling: 10,
    });
  });

  it('snaps to the smallest step that holds the peak', () => {
    assert.equal(cpuScale([3, 10]).ceiling, 10);
    assert.equal(cpuScale([3, 10.1]).ceiling, 25);
    assert.equal(cpuScale([40]).ceiling, 50);
    assert.equal(cpuScale([51]).ceiling, 100);
  });

  it('never goes past 100 % or breaks on no samples', () => {
    assert.deepEqual(cpuScale([130]), { peak: 130, ceiling: 100 });
    assert.deepEqual(cpuScale([]), { peak: 0, ceiling: 10 });
  });

  it('ignores samples that are not finite numbers for the peak', () => {
    assert.deepEqual(cpuScale([null, Number.NaN, 7]), { peak: 7, ceiling: 10 });
  });
});
