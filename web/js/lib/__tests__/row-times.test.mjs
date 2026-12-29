import assert from 'node:assert/strict';
import { it } from 'node:test';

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
  assert.equal(mergeRowTime({ state: 'failed', failedAt: 3 }).at, 3);
  assert.equal(mergeRowTime({ state: 'landed', finishedAt: 4 }).at, 4);
  assert.equal(mergeRowTime({ state: 'removed' }, 5).at, 5);
  assert.deepEqual(
    mergeRowTime({ state: 'landed', reviewedAt: 1, leftAt: 2 }),
    {
      at: 1,
      event: 'Reviewed',
      reviewed: true,
    }
  );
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
