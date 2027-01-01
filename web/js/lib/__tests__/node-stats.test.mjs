import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { cpuScale, jobLimitText, jobsText } from '../node-stats.mjs';

/**
 * A node whose server reports the limit it applies.
 *
 * @param {{ node?: number | null } & Record<string, unknown>} jobCapacity -
 * Its `jobCapacity`
 * @returns {{ capacity: number | null; jobCapacity: { node: number | null; settings: number; runnerSlots: number } }} A node capacity fixture with the configured runner and job slot limits.
 */
const node = jobCapacity => ({
  capacity: jobCapacity.node ?? null,
  jobCapacity: { node: null, settings: 3, runnerSlots: 0, ...jobCapacity },
});

describe('jobLimitText', () => {
  it('says the limit that applies and what decides it, without setting names', () => {
    assert.equal(
      jobLimitText(node({ limit: 2, source: 'node', node: 2 })),
      '2, set on this node'
    );
    assert.equal(
      jobLimitText(node({ limit: 1, source: 'settings', runnerSlots: 2 })),
      '1, set for all nodes, less 2 runner slots'
    );
    assert.equal(
      jobLimitText(node({ limit: 0, source: 'settings', settings: 0 })),
      'Paused in the settings'
    );
    assert.equal(
      jobLimitText(node({ limit: 0, source: 'capabilities' })),
      'None, agents are off'
    );
    assert.equal(
      jobLimitText(node({ limit: null, source: 'settings', settings: null })),
      'Set in its own settings'
    );
  });

  it("says a number set in the node's settings", () => {
    assert.equal(
      jobLimitText(node({ limit: 6, source: 'dashboard', dashboard: 6 })),
      '6, set in its settings'
    );
    assert.equal(
      jobLimitText(node({ limit: 0, source: 'dashboard', dashboard: 0 })),
      'Paused in its settings'
    );
  });

  it('reads an older server, which reports only the configured capacity', () => {
    assert.equal(jobLimitText({ capacity: 2 }), '2, set on this node');
    assert.equal(jobLimitText({ capacity: null }), 'Set in its own settings');
    assert.equal(jobLimitText({}), 'Set in its own settings');
  });
});

describe('jobsText', () => {
  it('counts the jobs a node runs out of those it may', () => {
    assert.equal(
      jobsText(node({ limit: 4, source: 'settings' }), 1),
      '1 of 4 running'
    );
    assert.equal(jobsText({ capacity: 2 }, 0), '0 of 2 running');
  });

  it('counts them alone where the limit is unknown', () => {
    assert.equal(
      jobsText(node({ limit: null, source: 'settings' }), 2),
      '2 running'
    );
    assert.equal(jobsText({}, 0), '0 running');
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
