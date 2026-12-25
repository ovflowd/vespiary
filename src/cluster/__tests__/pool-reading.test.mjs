import assert from 'node:assert/strict';
import { it } from 'node:test';

import { POOL_REASON } from '#executor/pool/reasons.mjs';

import { STALE_AFTER_MS } from '../constants.mjs';
import { datePool, recentPool } from '../pool-reading.mjs';

const NOW = 1_000_000_000;
const pool = {
  at: NOW,
  max: 100,
  used: 40,
  reserved: 0,
  hostFree: 60,
  reserve: 20,
  enforcedMax: null,
  pressure: false,
  reason: null,
};

it('keeps the reading whatever reason the scheduler gives', () => {
  for (const reason of Object.values(POOL_REASON)) {
    const reading = recentPool({ ...pool, reason }, NOW);
    assert.equal(reading?.reason, reason);
  }
  const newer = recentPool({ ...pool, reason: 'Not known yet' }, NOW);
  assert.deepEqual(newer, pool);
});

it('lets a reading that comes again go stale', () => {
  // The satellite's clock is far behind: only the arrival says how old it is.
  const taken = NOW - 3_600_000;
  const stats = { at: taken + 1000, pool: { ...pool, at: taken } };
  const first = datePool(stats, undefined, NOW);
  assert.equal(recentPool(first.pool, NOW)?.used, 40);
  const later = NOW + STALE_AFTER_MS;
  const again = datePool(stats, first.pool, later);
  assert.equal(recentPool(again.pool, later), null);
  const next = datePool(
    { at: taken + STALE_AFTER_MS, pool: { ...pool, at: taken + 60_000 } },
    again.pool,
    later
  );
  assert.equal(recentPool(next.pool, later)?.used, 40);
});

it('drops a reading that was stale when the host was sampled', () => {
  const stats = { at: NOW, pool: { ...pool, at: NOW - 2 * STALE_AFTER_MS } };
  const dated = datePool(stats, undefined, NOW);
  assert.equal(recentPool(dated.pool, NOW), null);
});
