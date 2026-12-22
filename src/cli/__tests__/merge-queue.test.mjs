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
  const [stopped] = compact([
    { ...lane, entries, paused: true, pauseReason: 'Base checks failed' },
  ]);
  assert.match(stopped, /^Demo → main \(paused: Base checks failed\) · /);
});

it('shows batch members and used attempts next to each entry', () => {
  const entry = {
    priority: 0,
    review: 'review',
    reviewedAt: 0,
    head: 'head',
    depends: [],
  };
  const lane = {
    project: 'p',
    name: 'Demo',
    base: 'main',
    key: 'k',
    paused: false,
    entries: [
      {
        ...entry,
        id: 'job-0',
        state: 'checking',
        batch: { ids: ['job-0', 'job-1'], opened: 0 },
      },
      {
        ...entry,
        id: 'job-1',
        state: 'checking',
        leader: 'job-0',
        stackedOn: 'job-0',
      },
      {
        ...entry,
        id: 'job-2',
        state: 'repairing',
        gate: { attempts: 1, limit: 2 },
      },
      {
        ...entry,
        id: 'job-3',
        state: 'waiting',
        attempt: 2,
        limit: 4,
        retryAt: 20,
        reason: 'Target moved',
      },
    ],
  };
  // A long title must not hide them.
  const rows = summary(lane, 10).map(row => ({
    ...row,
    title: 'x'.repeat(200),
  }));
  const lines = compact([{ ...lane, entries: rows }]);
  assert.match(
    lines[1],
    /^In progress · checking · batch 1 of 2 job-0 .*\[batch with job-1\]$/
  );
  assert.match(
    lines[2],
    /^In progress · checking · batch 2 of 2 job-1 .*\[batch with job-0\]$/
  );
  assert.match(
    lines[3],
    /preparing check repair 1 of 2 job-2 .*\[check repair 1 of 2\]$/
  );
  // A repair does not hold up the entries behind it.
  assert.match(lines[4], /^queued behind 1 .* job-3 .*\[attempt 2 of 4\]$/);
});
