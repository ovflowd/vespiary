import assert from 'node:assert/strict';
import { it } from 'node:test';

import { freshness } from '../usage-windows.mjs';
it('warns at twice the interval and always marks an hour stale', () => {
  assert.equal(freshness(1199999, 10), 'fresh');
  assert.equal(freshness(1200000, 10), 'aging');
  assert.equal(freshness(1200000, 0), 'fresh');
  assert.equal(freshness(3600000, 60), 'stale');
});
