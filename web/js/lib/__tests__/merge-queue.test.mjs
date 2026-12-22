import assert from 'node:assert/strict';
import { it } from 'node:test';

import { summary } from '../../../../src/git/queue-summary.mjs';
import {
  approval,
  mergeEntries,
  mergeBadge,
  pending,
  progress,
  queueCounts,
  queueViews,
  queued,
} from '../merge-queue.mjs';

it('counts active entries per base, dropping removals and retaining history', () => {
  const entries = mergeEntries([
    {
      base: 'main',
      entries: [
        'waiting',
        'removed',
        'failed',
        'landed',
        'checking',
        'waiting',
      ].map(state => ({ state })),
    },
  ]);
  assert.equal(entries.length, 5);
  assert.equal(entries.filter(pending).length, 3);
  assert.deepEqual(
    entries.map(e => e.position),
    [1, 2, 3, null, null]
  );
  assert.equal(entries[0].state, 'checking');
});
it('links pending and failed work to the entry and landed work to the tested commit', () => {
  const entry = { id: 'j', target: 'main', position: 3, state: 'waiting' };
  assert.equal(mergeBadge(entry)?.label, 'Merge queue #3');
  assert.equal(mergeBadge({ ...entry, state: 'landing' })?.label, 'Landing');
  assert.equal(
    mergeBadge({
      ...entry,
      state: 'failed',
      reason: 'VespiaryError: Queue dependency cycle',
    })?.title,
    'These entries wait for each other. Remove one of them.'
  );
  assert.match(mergeBadge(entry)?.link ?? '', /entry=j/);
  assert.equal(
    mergeBadge({
      ...entry,
      state: 'landed',
      candidate: 'abc12345',
      commitRoot: 'https://example.org/commit/',
    })?.link,
    'https://example.org/commit/abc12345'
  );
});

it('shows only approvals that cover this candidate or review window', () => {
  const entry = {
    approved: 'owner',
    approvedBase: 'b',
    approvedHead: 'c',
    base: 'b',
    candidate: 'c',
    reviewedAt: 100,
    author: 'author',
  };
  assert.equal(approval(entry, {}), 'Approved');
  const moved = { ...entry, base: 'new' };
  const grant = { since: 99, until: Date.now() + 60000, actor: 'owner' };
  assert.equal(approval(moved, {}), 'Pending');
  assert.equal(approval(moved, { grant }), 'Standing');
  assert.equal(
    approval(moved, { grant: { ...grant, actor: 'author' } }),
    'Pending'
  );
  assert.equal(approval(moved, { grant: { ...grant, since: 101 } }), 'Pending');
});

it('counts active jobs and unfinished merges, raising the tone for failures', () => {
  /** @type {{state:string,category?:string}[]} */
  const entries = [
    { state: 'waiting' },
    { state: 'needs decision' },
    { state: 'landed' },
    { state: 'removed' },
  ];
  const lanes = [{ entries }];
  assert.equal(queueCounts().mergeText, '');
  assert.equal(queueCounts({}, lanes).tone, 'warn');

  entries.push({ state: 'failed', category: 'Failed' });
  const counts = queueCounts({ queued: 12, running: 3, leased: 1 }, lanes);
  assert.equal(counts.active, 16);
  assert.equal(counts.mergeText, '2 waiting to merge, 1 failed');
  assert.equal(counts.tone, 'danger');
});

for (const state of ['needs verification', 'unknown: verify']) {
  it(`counts a merge in state "${state}" as failed, not waiting`, () => {
    const lane = /** @type {any} */ ({
      entries: [{ id: 'j', state, depends: [] }],
    });
    const entries = summary(lane, 0);
    const counts = queueCounts({}, [{ entries }]);
    assert.equal(counts.waiting, 0);
    assert.equal(counts.failed, 1);
    assert.equal(counts.tone, 'danger');
  });
}

it('offers the merge view and its count to admins only', () => {
  const failed = { state: 'failed', category: 'Failed' };
  const lanes = [{ entries: [{ state: 'waiting' }, failed] }];
  assert.deepEqual(
    queueViews({ queued: 2, running: 3 }, lanes, true).map(tab => tab.count),
    [5, undefined, 1]
  );
  assert.deepEqual(
    queueViews(undefined, undefined, false).map(tab => tab.id),
    ['active', 'history']
  );
});

it('describes batches and check repairs', () => {
  const member = { state: 'checking', stackedOn: 'a', leader: 'a' };
  assert.equal(queued(member), false);
  assert.equal(queued({ state: 'checking', stackedOn: 'a' }), true);
  assert.deepEqual(progress({ batchWith: ['a'] }), ['Lands with 1 other']);
  assert.deepEqual(progress({ batchWith: ['a', 'b'] }), [
    'Lands with 2 others',
  ]);
  assert.deepEqual(progress({ gate: { attempts: 1, limit: 2 } }), [
    'Check repair 1 of 2',
  ]);
  assert.deepEqual(progress({ gate: { attempts: 1 } }), ['Check repair 1']);
  assert.deepEqual(progress({ batchWith: [], gate: { attempts: 0 } }), []);
  const badge = mergeBadge({
    id: 'j',
    target: 'main',
    position: 1,
    state: 'repairing',
  });
  assert.match(String(badge?.title), /Repairing failed checks/);
});
