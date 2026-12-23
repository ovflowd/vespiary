import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  bareReason,
  dropReason,
  newestFirst,
  plainReason,
  retirement,
  retirements,
  statusReason,
} from '../merge-reasons.mjs';

describe('merge queue failures in plain words', () => {
  for (const [stored, plain] of /** @type {[string, RegExp|string][]} */ ([
    [
      'VespiaryError: Automatic reintegration disabled',
      /Retry to rebuild.*Requeue when the base moves/,
    ],
    [
      'VespiaryError: INTEGRATED\nEQUIVALENCE: COMPLETE',
      /^This change may already be on the target/,
    ],
    [
      'VespiaryError: Applying the reviewed range changes nothing, but the queue cannot confirm that the target contains it. Inspect the target',
      /^This change may already be on the target/,
    ],
    [
      'VespiaryError: Target kept moving. Retry when the branch is quieter.',
      /^The target branch kept moving/,
    ],
    [
      'VespiaryError: Target moved outside the queue after 3 retries',
      /^The target branch kept moving/,
    ],
    [
      'VespiaryError: Base or candidate changed too many times',
      /^The target branch kept moving/,
    ],
    [
      'VespiaryError: Integration branch changed repeatedly',
      /^The integration branch kept changing/,
    ],
    [
      'Error: Reviewed changes conflict with target',
      'Conflicts with the target branch. Queue a fix, or remove it.',
    ],
    [
      'Error: Reviewed changes conflict with target in src/a.mjs, b.md',
      'Conflicts with the target branch in src/a.mjs, b.md. Queue a fix, or remove it.',
    ],
    [
      'VespiaryError: Reviewed changes conflict with target. Landing them would restore a change the target removed after the work merged it',
      /^Landing this would bring back a change/,
    ],
    [
      'VespiaryError: New failures in checks 2',
      'New failures in check 2. Open the candidate log, then queue a fix.',
    ],
    [
      'VespiaryError: New failures in checks 1, 2',
      'New failures in checks 1, 2. Open the candidate log, then queue a fix.',
    ],
    ['VespiaryError: Missing checks', /reported no result/],
    [
      'VespiaryError: Base Required CI failed: build',
      /fails on the target branch.*Failed: build$/,
    ],
    [
      'VespiaryError: Required CI failed: build',
      'Required CI failed. Failed: build',
    ],
    [
      `VespiaryError: Unsigned or unverifiable commit ${'ab12cd3'.repeat(6).slice(0, 40)}`,
      /^Commit ab12cd3 has no signature/,
    ],
    [
      'Error: gh could not refresh the login on worker-1, run gh auth login',
      'The GitHub sign-in on worker-1 stopped working. Sign in again there, then retry.',
    ],
    [
      'VespiaryError: BLOCKER: unsafe\nchange',
      'The integration agent stopped: unsafe change',
    ],
    ['TypeError: odd', 'odd'],
    ['Error: VespiaryError: nested', 'nested'],
  ])) {
    it(stored.slice(0, 80).replaceAll(/\s+/g, ' '), () => {
      const text = plainReason(stored);
      if (typeof plain === 'string') {
        assert.equal(text, plain);
      } else {
        assert.match(text, plain);
      }
      assert.doesNotMatch(text, /Error:|EQUIVALENCE/);
    });
  }

  it('copes with a missing reason', () => {
    assert.equal(bareReason(), '');
    assert.equal(plainReason(undefined), '');
  });
});

it('says what an open entry does or waits for', () => {
  const entry = { state: 'waiting', depends: [], target: 'main' };
  const lane = new Map(
    [
      { id: 'j_a', title: 'First', state: 'checking' },
      { id: 'j_b', title: 'Second', state: 'landed' },
    ].map(e => [e.id, e])
  );
  assert.equal(statusReason(entry), 'Next up');
  assert.equal(
    statusReason({ ...entry, queuedBehind: 1 }),
    'Behind 1 other entry'
  );
  assert.equal(
    statusReason({ ...entry, queuedBehind: 2 }),
    'Behind 2 other entries'
  );
  assert.equal(statusReason({ ...entry, paused: true }), 'The queue is paused');
  assert.equal(
    statusReason({ ...entry, depends: ['j_a', 'j_b'] }, lane),
    'Waits for First'
  );
  assert.equal(
    statusReason({ ...entry, depends: ['j_gone'] }, lane),
    'Waits for j_gone'
  );
  assert.equal(statusReason({ ...entry, depends: ['j_b'] }, lane), 'Next up');
  assert.equal(
    statusReason({ ...entry, reason: 'Error: Target moved. Rebuilding' }),
    'Target moved. Rebuilding'
  );
  const running = { ...entry, state: 'rebasing', reason: 'Target moved' };
  assert.equal(statusReason(running), 'Rebuilding on main');
  assert.equal(
    statusReason({ ...running, reason: undefined, stackedOn: 'j_a' }),
    'Next up'
  );
  assert.equal(
    statusReason({ state: 'checking', stackedOn: 'j_a', leader: 'j_a' }),
    'Running checks'
  );
  for (const [stage, text] of /** @type {const} */ ([
    ['repairing', 'Repairing failed checks'],
    ['reviewing', 'Reviewing the check repair'],
  ])) {
    const repair = { state: 'repairing', reason: 'odd', gate: { stage } };
    assert.equal(statusReason(repair), text);
  }
  assert.match(
    statusReason({ ...entry, state: 'unknown: verify' }),
    /could not tell whether this landed/
  );
  assert.equal(
    statusReason({ ...entry, state: 'needs decision' }),
    'Waiting for an owner to approve landing'
  );
  assert.equal(
    statusReason({ ...entry, state: 'failed', reason: 'odd' }),
    'odd'
  );
});

it('names every way to leave the queue', () => {
  const target = 'main';
  assert.deepEqual(
    ['landed', 'landed-equivalent', 'superseded', 'removed'].map(state => {
      const { label, why } = retirement({ state, target, reason: 'old' });
      return `${label}: ${why}`;
    }),
    [
      'Landed: Pushed to main',
      'Already landed: main already had this change',
      'Replaced: By',
      'Removed: By',
    ]
  );
  assert.equal(
    retirement({ state: 'retired', reason: 'Source branch deleted' }).why,
    'By the queue: its branch was deleted'
  );
  assert.equal(retirement({ state: 'retired' }).why, 'By the queue');
  assert.equal(
    dropReason('Review older than 30 days'),
    'its review was older than 30 days'
  );
  assert.equal(dropReason('job j_x not found'), 'its job was deleted');
  assert.equal(dropReason('Something new'), 'Something new');
});

/** @param {string} action - Audit action
 * @param {string} target - Entry
 * @param {number} at - Time
 * @param {object} [data] - Details */
const row = (action, target, at, data = { base: 'main' }) => ({
  action,
  target,
  at,
  actor: 'cli',
  data,
});

describe('retirement records', () => {
  const lane = {
    base: 'main',
    entries: [
      { id: 'a', state: 'removed', reviewedAt: 1 },
      { id: 'b', state: 'landed', reviewedAt: 2 },
      { id: 'c', state: 'landed-equivalent', reviewedAt: 25 },
      { id: 'd', state: 'removed', reviewedAt: 4 },
    ],
  };
  const records = retirements(
    [
      row('merge.landed', 'a', 90),
      row('merge.remove', 'a', 40, {}),
      row('merge.remove', 'a', 10),
      row('merge.landed', 'b', 35, { base: 'next' }),
      row('merge.landed', 'b', 30),
      row('merge.add', 'c', 80),
    ],
    lane
  );

  it('takes the latest matching action on the same branch', () => {
    assert.equal(records.get('a')?.at, 40);
    assert.equal(records.get('a')?.actor, 'cli');
    assert.equal(records.get('b')?.at, 30);
    assert.equal(records.has('c'), false);
    assert.equal(records.has('d'), false);
  });

  it('sorts by retirement and falls back to the review', () => {
    const before = lane.entries.map(e => e.id);
    assert.deepEqual(
      newestFirst(lane.entries, records).map(e => e.id),
      ['a', 'b', 'c', 'd']
    );
    assert.deepEqual(
      lane.entries.map(e => e.id),
      before
    );
  });
});
