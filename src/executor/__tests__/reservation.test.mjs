import assert from 'node:assert/strict';
import { it } from 'node:test';

import { jobReservation, memorySlots } from '../limits.mjs';

const gib = 2 ** 30;
const budget = 6 * gib;
const host = { total: 16 * gib, available: 11 * gib };

it('blocks a third job when one of two jobs releases its 5 GiB before sampling', () => {
  const reserved = jobReservation(budget, [{}, {}], 0);
  assert.equal(reserved, 12 * gib);
  assert.equal(memorySlots(host, budget, reserved), 0);
});

it('reserves deferred leases even before launch', () => {
  const reserved = jobReservation(budget, [], 1);
  assert.equal(reserved, budget);
  assert.equal(memorySlots(host, budget, reserved), 0);
});

it('keeps larger launch budgets alongside deferred leases', () => {
  const jobs = [{ limits: { memoryMax: 7 * gib } }];
  assert.equal(jobReservation(budget, jobs, 1), 13 * gib);
});

it('admits one job on an idle host even under memory pressure', () => {
  const reserved = jobReservation(budget, [], 0);
  assert.equal(
    memorySlots({ ...host, available: gib }, budget, reserved, true),
    1
  );
});
