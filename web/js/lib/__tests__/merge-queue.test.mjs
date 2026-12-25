import assert from 'node:assert/strict';
import { it } from 'node:test';

import { summary } from '../../../../src/git/queue-summary.mjs';
import {
  approval,
  company,
  mergeEntries,
  mergeBadge,
  mostlyLanded,
  pending,
  queueCounts,
  queueViews,
  queued,
  triesText,
  workText,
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
  assert.equal(approval(entry, {}), 'Landing approved');
  const moved = { ...entry, base: 'new' };
  const grant = { since: 99, until: Date.now() + 60000, actor: 'owner' };
  assert.equal(approval(moved, {}), '');
  assert.equal(approval(moved, { grant }), 'Standing landing approval');
  assert.equal(approval(moved, { grant: { ...grant, actor: 'author' } }), '');
  assert.equal(approval(moved, { grant: { ...grant, since: 101 } }), '');
  const refused = { ...moved, candidate: 'b', unproven: 'b' };
  assert.equal(approval(refused, { grant }), '');
  assert.equal(
    approval({ ...refused, unproven: 'older' }, { grant }),
    'Standing landing approval'
  );
});

it('says how much of the change the target holds', () => {
  assert.equal(mostlyLanded({ target: 'main' }), '');
  assert.match(
    mostlyLanded({ target: 'main', overlap: { files: 14, contained: 12 } }),
    /^Mostly on main: 12 of 14 files\. Remove it/
  );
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
  const counts = queueCounts(
    { queued: 12, running: 3, leased: 1, parked: 2, failed: 9 },
    lanes
  );
  // As many as the active view lists, parked ones too.
  assert.equal(counts.active, 18);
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

it('describes batches and the job behind an entry', () => {
  const member = { state: 'checking', stackedOn: 'a', leader: 'a' };
  assert.equal(queued(member), false);
  assert.equal(queued({ state: 'checking', stackedOn: 'a' }), true);
  assert.equal(company({ batchWith: ['a'] }), 'Lands with 1 other');
  assert.equal(company({ batchWith: ['a', 'b'] }), 'Lands with 2 others');
  assert.equal(company({ batchWith: [] }), '');
  const work = { text: 'Fix running', since: 0 };
  assert.deepEqual(
    [30, 270, 3600, 7500].map(seconds => workText(work, seconds * 1000)),
    [
      'Fix running',
      'Fix running, 4 min',
      'Fix running, 1 h',
      'Fix running, 2 h 5 min',
    ]
  );
  assert.equal(workText({ text: 'Fix failed' }, 5000), 'Fix failed');
  assert.equal(triesText({}, 0), '');
  assert.equal(triesText({ tries: { used: 5 } }, 0), 'Try 5');
  const tries = { used: 2, limit: 4 };
  assert.equal(triesText({ tries, retryAt: 100 }, 200), 'Try 2 of 4');
  assert.equal(
    triesText({ tries, retryAt: 42000 }, 0),
    'Try 2 of 4 · next in 42 s'
  );
  const badge = mergeBadge({
    id: 'j',
    target: 'main',
    position: 1,
    state: 'repairing',
  });
  assert.match(String(badge?.title), /Repairing failed checks/);
});
