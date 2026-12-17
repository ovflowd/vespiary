import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { capacityLabel, cpuScale } from '../node-stats.mjs';

describe('capacityLabel', () => {
  it('says that a node with capacity 0 runs no jobs', () => {
    assert.equal(capacityLabel(0), '0, runs no jobs');
  });

  it('shows a set capacity as the number', () => {
    assert.equal(capacityLabel(2), '2');
  });

  it('falls back to the settings default when unset', () => {
    assert.equal(capacityLabel(null), 'settings default');
    assert.equal(capacityLabel(undefined), 'settings default');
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
