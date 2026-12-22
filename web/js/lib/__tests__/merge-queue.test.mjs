import assert from 'node:assert/strict';
import { it } from 'node:test';

import {
  approval,
  mergeEntries,
  mergeBadge,
  pending,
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
