import assert from 'node:assert/strict';
import { it } from 'node:test';

import { summary } from '#git/queue-summary.mjs';

import { compact } from '../commands/merge-queue.mjs';

it('summarizes live work without dumping history or check details', () => {
  const lane = {
    project: 'p',
    name: 'Demo',
    base: 'main',
    key: 'k',
    paused: false,
    entries: [
      'checking',
      'waiting',
      'waiting',
      'failed',
      'removed',
      'superseded',
      'landed-equivalent',
    ].map((state, i) => ({
      id: `job-${i}`,
      priority: 0,
      review: 'review',
      reviewedAt: 0,
      state,
      head: 'head',
      depends: i === 1 ? ['job-3'] : [],
      reason: i === 3 ? 'conflict' : undefined,
      results: ['x'.repeat(5000)],
    })),
  };
  const lines = compact([{ ...lane, entries: summary(lane, 10) }]);
  assert.deepEqual(lines, [
    'Demo → main · 4 active · 3 retired',
    'In progress · checking job-0',
    'Blocked · after job-3 job-1',
    'queued behind 1 job-2',
    'Blocked · conflict job-3',
  ]);
  lane.entries[0].state = 'landing';
  Object.assign(lane.entries[2], { state: 'checking', stackedOn: 'job-0' });
  const entries = summary(lane, 10);
  assert.equal(entries[2].category, 'Waiting');
  const active = compact([
    { ...lane, entries, landingLock: { owner: 'node' } },
  ]);
  assert.equal(active[1], 'landing: job-0 node');
  assert.equal(active[3], 'queued behind 1 job-2');
});
