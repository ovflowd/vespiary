import assert from 'node:assert/strict';
import { it } from 'node:test';

import { localDelivery, utcDelivery } from '../delivery.mjs';

it('keeps quiet hours in UTC across midnight and fractional offsets', () => {
  const legacy = { channels: ['web'], kinds: ['approval'], start: 22, end: 6 };
  const local = localDelivery(legacy, -345);
  assert.equal(local.start, '03:45');
  assert.equal(local.end, '11:45');
  const stored = utcDelivery({ ...local, start: '01:10' }, -345);
  assert.equal(stored.start, 19);
  assert.equal(stored.startMinute, 25);
  assert.equal(localDelivery(stored, 210).start, '15:55');
  assert.equal(localDelivery({ ...legacy, start: 6 }).quiet, false);
  assert.deepEqual(localDelivery().channels, []);
  assert.deepEqual(localDelivery().kinds, ['approval', 'request']);
});
