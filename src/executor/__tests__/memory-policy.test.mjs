import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  assessMemory,
  explainsPsi,
  grantedLimit,
  growthReserve,
  growthRoom,
  heldByLimit,
  raisedLimit,
  softFloor,
  stalledByLimit,
  throttledLimit,
} from '../memory-policy.mjs';

const gib = 2 ** 30;
const mib = 2 ** 20;

describe('memory policy', () => {
  const node = {
    psi: 0,
    poolPsi: 0,
    threshold: 5,
    host: { total: 16 * gib, available: 12 * gib },
    reserve: 1.6 * gib,
    used: 3 * gib,
    max: 12 * gib,
    selfInflicted: false,
  };
  /**
   * @param {number} available - Host bytes
   * @returns {{ total: number; available: number; }}
   */
  const host = available => ({ total: 16 * gib, available });
  for (const [name, fields, expected] of /** @type {const} */ ([
    ['is quiet', {}, 'ok'],
    ['has high PSI and memory to spare', { psi: 99.6, poolPsi: 99.6 }, 'ok'],
    [
      'has high host PSI and little memory',
      { psi: 6, host: host(3 * gib) },
      'pressure',
    ],
    [
      'has high pool PSI and a nearly full pool',
      { poolPsi: 6, used: 11 * gib },
      'pressure',
    ],
    ['has little memory but no stalls', { host: host(3 * gib) }, 'ok'],
    [
      'has little memory and a job stalled by its limit',
      { psi: 99, host: host(3 * gib), selfInflicted: true },
      'limit',
    ],
    ['breaches the reserve before PSI rises', { host: host(gib) }, 'pressure'],
    [
      'breaches the reserve while a job is held',
      { psi: 99, host: host(gib), selfInflicted: true },
      'pressure',
    ],
    ['fills the pool', { used: 12 * gib }, 'pressure'],
    [
      'keeps no reserve but runs low',
      { psi: 50, reserve: 0, host: host(gib) },
      'pressure',
    ],
    ['cannot read PSI', { psi: null, poolPsi: null }, 'ok'],
  ])) {
    it(`calls it ${expected} when the node ${name}`, () => {
      assert.equal(assessMemory({ ...node, ...fields }), expected);
    });
  }

  it('distrusts PSI until its average settles after a job was held', () => {
    assert.equal(explainsPsi(undefined, 1000), false);
    assert.equal(explainsPsi(1000, 30_999), true);
    assert.equal(explainsPsi(1000, 31_000), false);
  });

  it('spots jobs stalled by their own limit', () => {
    // The first case has the counters measured on a stalled satellite.
    const stuck = {
      current: 2949746688,
      unreclaimable: 2811289600,
      softLimit: 2409848832,
      ceiling: 6442450944,
      psi: 99.6,
    };
    for (const [fields, expected] of /** @type {const} */ ([
      [{}, true],
      [{ current: 2 * gib, unreclaimable: gib }, false],
      [{ softLimit: null }, false],
      [{ current: null }, false],
      [{ softLimit: stuck.ceiling, current: stuck.ceiling }, false],
      [{ unreclaimable: null }, true],
      // Spare cache is simply dropped, unless the job keeps reading it back.
      [{ unreclaimable: gib, psi: 0 }, false],
      [{ unreclaimable: gib, psi: 40 }, true],
    ])) {
      assert.equal(
        heldByLimit({ ...stuck, ...fields }, 5),
        expected,
        JSON.stringify(fields)
      );
    }
  });

  it('never throttles below what a job cannot give back', () => {
    for (const [current, unreclaimable, softLimit, expected] of [
      [4 * gib, gib, null, 3 * gib],
      [4 * gib, 3 * gib, null, softFloor(3 * gib)],
      [4 * gib, 4 * gib, 4 * gib, null],
      [2949746688, 2811289600, 2409848832, null],
      [4 * gib, gib, 2 * gib, null],
      // Nothing to reclaim, but a limit far above usage is room to grow.
      [2.7 * gib, 2.6 * gib, 3.5 * gib, Math.floor(softFloor(2.6 * gib))],
      [4 * gib, 4 * gib, null, Math.floor(softFloor(4 * gib))],
      [4 * gib, null, null, null],
      [null, null, null, null],
    ]) {
      const limit = throttledLimit({
        current: /** @type {number|null} */ (current),
        unreclaimable: /** @type {number|null} */ (unreclaimable),
        softLimit: /** @type {number|null} */ (softLimit),
        ceiling: 6 * gib,
      });
      assert.equal(limit, expected);
    }
    const job = {
      current: 4 * gib,
      unreclaimable: 4 * gib,
      softLimit: 5 * gib,
      ceiling: 6 * gib,
    };
    assert.equal(throttledLimit(job, 128 * mib), 4 * gib + 128 * mib);
    assert.equal(throttledLimit(job, 0), 4 * gib);
    assert.equal(softFloor(gib), gib + 256 * mib);
    assert.equal(softFloor(10 * gib), 11 * gib);
  });

  it('raises a limit within the room, the ceiling and its own reservation', () => {
    const job = {
      current: 2 * gib,
      unreclaimable: 2 * gib,
      softLimit: 2 * gib,
      estimate: 2 * gib,
      ceiling: 6 * gib,
      growth: 0,
    };
    for (const [fields, room, expected] of /** @type {const} */ ([
      [{}, 8 * gib, 3 * gib],
      [{ current: 5 * gib, softLimit: 5 * gib }, 8 * gib, 6 * gib],
      [{ estimate: 4 * gib }, 8 * gib, 4 * gib],
      [{}, 512 * mib, 2.5 * gib],
      [{}, 32 * mib, null],
      [{}, 0, null],
      [{ growth: gib }, 0, 3 * gib],
      [{ ceiling: 2 * gib + mib }, gib, 2 * gib + mib],
      [{ current: 3 * gib }, 0, 3 * gib],
      [{ softLimit: null }, 8 * gib, null],
    ])) {
      assert.equal(
        raisedLimit({ ...job, ...fields }, room),
        expected,
        JSON.stringify({ fields, room })
      );
    }
  });

  it('keeps raised limits reserved until usage had time to follow', () => {
    assert.equal(grantedLimit(3 * gib, 0, 119_999), 3 * gib);
    assert.equal(grantedLimit(3 * gib, 0, 120_000), 0);
    assert.equal(grantedLimit(3 * gib, undefined, 0), 0);
    const job = {
      current: gib,
      estimate: 2 * gib,
      ceiling: 6 * gib,
      growing: false,
    };
    assert.equal(growthReserve(job), 0);
    assert.equal(growthReserve({ ...job, growing: true }), gib);
    assert.equal(growthReserve({ ...job, granted: 4 * gib }), 3 * gib);
    assert.equal(growthReserve({ ...job, current: null }), 6 * gib);
  });

  it('tells a stalled job from one that only drops cache', () => {
    assert.equal(stalledByLimit(true, 99.6), true);
    assert.equal(stalledByLimit(true, 10), false);
    assert.equal(stalledByLimit(true, null), false);
    assert.equal(stalledByLimit(false, 99.6), false);
  });

  it('counts job cache as used in the pool and on the host', () => {
    // 12 GiB may be promised, 2% stays back.
    const pool = { max: (12 * gib) / 0.98, reserve: 2 * gib, used: 9 * gib };
    for (const [available, reserved, cache, expected] of /** @type {const} */ ([
      [12 * gib, gib, 4 * gib, 2 * gib],
      [8 * gib, gib, 4 * gib, gib],
      [8 * gib, 0, gib, 3 * gib],
      [6 * gib, gib, 4 * gib, 0],
      [gib, 0, 0, 0],
    ])) {
      assert.equal(
        growthRoom({ available }, { ...pool, reserved }, cache),
        expected
      );
    }
  });

  it('never promises jobs more than the pool holds', () => {
    // Three jobs at 4 GiB, 1.5 GiB of it cache, in a pool of 12.6 GiB.
    const max = 12.6 * gib;
    const current = 4 * gib;
    const limits = [4.05 * gib, 4.05 * gib, 4.05 * gib];
    for (const index of limits.keys()) {
      const growth = limits.map(limit => limit - current);
      const reserved = growth.reduce((sum, bytes) => sum + bytes, 0);
      const room = growthRoom(
        { available: 7.8 * gib },
        { max, reserve: 1.68 * gib, used: 3 * current, reserved },
        4.5 * gib
      );
      const softLimit = limits[index] ?? 0;
      const raised = raisedLimit(
        {
          current,
          unreclaimable: 2.5 * gib,
          softLimit,
          estimate: 1.5 * gib,
          ceiling: 6.3 * gib,
          growth: growth[index] ?? 0,
        },
        room
      );
      limits[index] = raised ?? softLimit;
    }
    assert.ok(Math.max(...limits) > 4.05 * gib, 'some room was granted');
    assert.ok(limits.reduce((sum, limit) => sum + limit, 0) <= max);
  });
});
