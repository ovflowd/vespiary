import assert from 'node:assert/strict';
import { it } from 'node:test';

import { stamp } from '#git/queue/digest.mjs';

import { priorityTier } from '../../components/job-priority.mjs';
import { shortAgo } from '../format.mjs';
import { jobRowTime, mergeRowTime } from '../row-times.mjs';

it('maps stored priority to all four tiers at their boundaries', () => {
  const priorities = [-1000, -1, 0, 1, 899, 900, 1000];
  assert.deepEqual(priorities.map(priorityTier), [
    'P3',
    'P3',
    'P2',
    'P1',
    'P1',
    'P0',
    'P0',
  ]);
});

it('formats a single short relative unit and switches to days at 24 hours', t => {
  const now = 1760000000000;
  t.mock.method(Date, 'now', () => now);
  const hour = 3600000;
  assert.equal(shortAgo(now - 6.5 * hour), '6h ago');
  assert.equal(shortAgo(now - 28 * hour - 240000), '1d ago');
  assert.equal(shortAgo(now - 120000), '2m ago');
  assert.equal(shortAgo(now + hour), 'in 1h');
});

it('labels the merge state transition and falls back to known milestones', () => {
  for (const [state, event] of [
    ['waiting', 'Queued'],
    ['needs decision', 'Waiting for approval since'],
    ['checking', 'Checking since'],
    ['repairing', 'Repairing since'],
    ['failed', 'Failed'],
    ['landed', 'Landed'],
  ]) {
    assert.deepEqual(mergeRowTime({ state, stateAt: 2, reviewedAt: 1 }), {
      at: 2,
      event,
      reviewed: false,
    });
  }
  assert.equal(mergeRowTime({ state: 'landed', finishedAt: 4 }).at, 4);
  assert.equal(mergeRowTime({ state: 'removed' }, 5).at, 5);
});

for (const [name, fields, at, event] of /** @type {const} */ ([
  [
    'standing approval',
    { state: 'needs decision', stateAt: 2, ciWait: { since: 3 } },
    3,
    'Waiting for required checks since',
  ],
  [
    'selected checks',
    { state: 'approved', stateAt: 2, ciWait: { since: 3 } },
    3,
    'Waiting for required checks since',
  ],
  [
    'older standing approval',
    {
      state: 'needs decision',
      stateAt: 2,
      reason: 'The standing approval waits for the required checks of a',
      checksWait: { since: 3 },
    },
    3,
    'Waiting for required checks since',
  ],
  [
    'older selected checks',
    {
      state: 'approved',
      stateAt: 2,
      reason: 'Waiting for successful GitHub checks: test',
    },
    1,
    'Reviewed',
  ],
  ['older failure without a timestamp', { state: 'failed' }, 1, 'Reviewed'],
  [
    'legacy failure with unmarked failedAt',
    { state: 'failed', failedAt: 2 },
    1,
    'Reviewed',
  ],
  [
    'recorded failure with stateAt and failedAt',
    { state: 'failed', failedAt: 2, stateAt: 3 },
    3,
    'Failed',
  ],
])) {
  it(`labels the merge clock for ${name} after a retention pass`, () => {
    const entry = { reviewedAt: 1, ...fields };
    stamp(/** @type {any} */ ({ entries: [entry] }), 5);
    assert.deepEqual(mergeRowTime(entry), {
      at,
      event,
      reviewed: event === 'Reviewed',
    });
  });
}

for (const state of [
  'removed',
  'retired',
  'superseded',
  'landed',
  'landed-equivalent',
]) {
  it(`distinguishes stored and estimated departure times for ${state}`, () => {
    const stored = { state, reviewedAt: 1, leftAt: 2 };
    const estimated = { state, reviewedAt: 1 };
    stamp(/** @type {any} */ ({ entries: [stored, estimated] }), 5);
    assert.deepEqual(mergeRowTime(stored), {
      at: 2,
      event: 'Departure time from older queue data',
      reviewed: false,
    });
    assert.deepEqual(mergeRowTime(estimated), {
      at: 1,
      event: 'Reviewed',
      reviewed: true,
    });
    assert.equal(mergeRowTime(estimated, 3).at, 3);
  });
}

for (const [name, cancelledAt, at] of /** @type {const} */ ([
  ['parked then cancelled', 4, 4],
  ['older cancellation', undefined, 3],
])) {
  it(`uses the cancellation clock for ${name}`, () => {
    assert.deepEqual(
      jobRowTime({ state: 'cancelled', finishedAt: 3, cancelledAt }),
      { at, event: 'Cancelled' }
    );
  });
}

it('keeps retention timestamps when the original event is unknown', () => {
  const failed = { state: 'failed', reviewedAt: 1 };
  const removed = { state: 'removed', reviewedAt: 1 };
  const lane = /** @type {any} */ ({ entries: [failed, removed] });
  stamp(lane, 5);
  stamp(lane, 6);
  assert.equal(lane.entries[0].failedAt, 5);
  assert.equal(lane.entries[1].leftAt, 5);
});

it('uses the job timestamp that matches its current state', () => {
  const job = { createdAt: 1, startedAt: 2, finishedAt: 3 };
  assert.deepEqual(jobRowTime({ ...job, state: 'queued' }), {
    at: 1,
    event: 'Created',
  });
  assert.deepEqual(jobRowTime({ ...job, state: 'running' }), {
    at: 2,
    event: 'Started',
  });
  assert.deepEqual(jobRowTime({ ...job, state: 'parked' }), {
    at: 3,
    event: 'Parked',
  });
  assert.deepEqual(jobRowTime({ ...job, state: 'succeeded' }), {
    at: 3,
    event: 'Finished',
  });
});
