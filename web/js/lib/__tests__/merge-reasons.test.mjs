import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  bareReason,
  beingFixed,
  dropReason,
  isReviewRefusal,
  newestFirst,
  plainReason,
  reasonSummary,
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
      'VespiaryError: `npm test` could not run: command not found. Base checks failed',
      "`npm test` could not run: command not found. Fix the command or the project's setup command, then retry.",
    ],
    [
      'VespiaryError: `npm test` could not run: command not found. `./lint` could not run: not executable',
      "`npm test` could not run: command not found. `./lint` could not run: not executable. Fix the command or the project's setup command, then retry.",
    ],
    [
      'VespiaryError: Base Required CI failed: build',
      /fails on the target branch.*Failed: build$/,
    ],
    [
      'VespiaryError: Required CI failed: build',
      'Required CI failed. Fix it or run it again, then retry. Failed: build',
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
      'The integration agent stopped. Queue a fix, or remove it. Reason: unsafe change',
    ],
    [
      'VespiaryError: Checks could not run. oxfmt is not installed in the check job. Add an install step before it',
      'oxfmt is not installed in the check job. Add an install step before it, then retry.',
    ],
    [
      'VespiaryError: The target itself fails checks 1, which this queue does not allow. Fix the target first',
      'Check 1 already fails on the target branch. Fix it there, then retry.',
    ],
    [
      'VespiaryError: The target itself fails checks 1, 3, which this queue does not allow. Fix the target first',
      'Checks 1, 3 already fail on the target branch. Fix them there, then retry.',
    ],
    [
      'VespiaryError: New failures in checks 2. The target itself fails checks 1, which this queue does not allow. Fix the target first',
      'The target branch itself fails checks 1. Fix them there, then retry. This work also fails checks 2.',
    ],
    [
      'VespiaryError: build-1 lost its connection',
      'build-1 lost its connection. Check the node, then retry.',
    ],
    [
      'VespiaryError: lease expired: node n_01maabc stopped heartbeating',
      'A node lost its connection. Check your nodes, then retry.',
    ],
    [
      'VespiaryError: Git cannot run in its sandbox: bwrap: No permissions',
      'Git cannot run in its sandbox where the merge queue runs. Follow the alert of that node, then retry.',
    ],
    [
      'Error: ENOSPC: no space left on device, mkdir /x',
      'The disk where the merge queue runs is full. Free up space there, then retry.',
    ],
    [
      'VespiaryError: git fetch failed: fatal: No space left on device',
      'The disk where the merge queue runs is full. Free up space there, then retry.',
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
  const landingDenied =
    'You wrote this work, so another person has to approve it.';
  assert.equal(
    statusReason({ ...entry, state: 'needs decision', landingDenied }),
    landingDenied
  );
  assert.equal(
    statusReason({ ...entry, state: 'failed', reason: 'Error: odd.' }),
    'odd. Open its log, then retry or remove it.'
  );
});

it('leaves out what the job behind an entry says itself', () => {
  const work = { kind: 'checks', state: 'running', text: 'Checks running' };
  const entry = { state: 'checking', target: 'main', work };
  assert.equal(statusReason(entry), '');
  assert.equal(
    statusReason({
      ...entry,
      state: 'repairing',
      gate: { stage: 'repairing', failure: 'New failures in checks 1' },
    }),
    'New failures in checks 1'
  );
});

it('gives no advice beside a fix, and none beyond what a person has to do', () => {
  const conflict = {
    state: 'failed',
    reason: 'Reviewed changes conflict with target in src/a.mjs, b.md',
  };
  /**
   * @param {string} state - Of the fix job
   * @returns {string} The display message for the fix job in this state.
   */
  const fixed = state =>
    statusReason({ ...conflict, work: { kind: 'fix', state } });
  for (const state of ['queued', 'running', 'succeeded', 'failed']) {
    assert.equal(
      fixed(state),
      'Conflicts with the target branch in src/a.mjs, b.md.'
    );
  }
  assert.equal(
    statusReason({
      state: 'failed',
      needsPerson: true,
      reason: 'Install the key in the signer, then retry',
    }),
    'Install the key in the signer, then retry.'
  );
});

it('adds nothing to a lost job that already says what to do', () => {
  const reason =
    'The process of the job on build-1 ended without a result. The node may have restarted or run out of memory. Check it, then retry';
  assert.equal(
    statusReason({ state: 'failed', needsPerson: true, reason }),
    `${reason}.`
  );
  const cancelled = 'Somebody cancelled the job. Retry to start it again';
  assert.equal(
    statusReason({ state: 'failed', needsPerson: true, reason: cancelled }),
    `${cancelled}.`
  );
});

it('says what to do once the Git host failed too often', () => {
  for (const reason of [
    'git fetch failed: fatal: the remote end hung up unexpectedly',
    'cannot verify branch protection for main: fetch failed (ETIMEDOUT)',
    'git transport failed: connection reset by peer HTTP 502',
    'HTTP 502 from git.example.org',
  ]) {
    const e = { state: 'failed', needsPerson: true, reason };
    const advice = 'Retry when the Git host answers again.';
    assert.equal(statusReason(e), `${reason}. ${advice}`);
  }
  assert.equal(
    statusReason({
      state: 'failed',
      needsPerson: true,
      reason: 'landing lease lost',
    }),
    'landing lease lost. Open its log, then retry or remove it.'
  );
  assert.equal(
    statusReason({
      state: 'failed',
      needsPerson: true,
      reason:
        'The project needs a signature but has no signing key. Choose a Git profile that signs, or turn off “Require signature”',
    }),
    'The project needs a signature but has no signing key. Choose a Git profile that signs, or turn off “Require signature”.'
  );
});

/** @param {string} kind - Job
 * @param {string} state - Its state
 * @returns {boolean} Whether the check passes for its state.
 */
const blocked = (kind, state) => beingFixed({ work: { kind, state } });

it('offers another try only while no fix stands in its way', () => {
  for (const state of ['queued', 'leased', 'running', 'succeeded', 'parked']) {
    assert.equal(blocked('fix', state), true, state);
    assert.equal(blocked('fixReview', state), true, state);
  }
  assert.equal(blocked('fixReview', 'failed'), true);
  assert.equal(blocked('fix', 'failed'), false);
  assert.equal(blocked('fix', 'cancelled'), false);
  assert.equal(blocked('checks', 'succeeded'), false);
  assert.equal(beingFixed({}), false);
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
      'Already landed: Already on main',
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
  assert.equal(
    dropReason('Failed for more than 72 hours'),
    'it had failed for over 72 hours'
  );
  assert.equal(dropReason('Something new'), 'Something new');
});

it('says in plain words why the queue did not take approved work', () => {
  for (const [stored, plain] of [
    [
      'Enable automatic enrollment for this merge queue',
      'automatic queuing was off',
    ],
    [
      'Review approval requires manual queue enrollment',
      'automatic queuing was off',
    ],
    ['Queue dependencies first', 'work it depends on is not in the queue'],
    ['Superseded by another fix round', 'a newer round of the work exists'],
    [
      'Latest review must approve this exact head',
      'its latest review has not approved this commit',
    ],
    [
      'Source branch or reviewed commit already queued',
      'another job in the queue has the same branch or commit',
    ],
    ['Already queued', 'it was removed from the queue before'],
  ]) {
    assert.equal(dropReason(stored), plain);
  }
});

/** @param {string} action - Audit action
 * @param {string} target - Entry
 * @param {number} at - Time
 * @param {object} [data] - Details
 * @returns {{ action: string; target: string; at: number; actor: string; data: object }} The action, target, at and data.
 */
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

it('says why a standing approval does not land an entry yet', () => {
  const entry = { state: 'needs decision', category: 'Landing' };
  const owner = 'Waiting for an owner to approve landing';
  assert.equal(statusReason(entry), owner);
  assert.equal(statusReason({ ...entry, reason: 'Returned' }), owner);
  for (const reason of [
    'The standing approval waits for the required checks of abc',
    'The standing approval does not apply, so a person has to approve this. HTTP 404',
  ]) {
    assert.equal(statusReason({ ...entry, reason }), reason);
  }
});

it('summarizes a lightweight review refusal even after repair attempts', () => {
  const reason =
    'The lightweight review rejected the result in CHANGELOG.md. Queue a fix or submit the change on the current target for a new review';
  assert.equal(
    reasonSummary(reason),
    'Lightweight review rejected CHANGELOG.md'
  );
  assert.equal(isReviewRefusal(reason), true);
  assert.equal(statusReason({ state: 'failed', reason }), reason);
  assert.equal(
    reasonSummary(`Repair attempts exhausted. ${reason}`),
    reasonSummary(reason)
  );
  assert.equal(
    isReviewRefusal(`VespiaryError: Repair attempts exhausted. ${reason}`),
    true
  );
  assert.equal(
    isReviewRefusal('The lightweight review gave no verdict'),
    false
  );
});

it('shows missing workflow instructions while waiting for CI or approval', () => {
  const reason =
    'Required check not reported for abc: build. Run its workflow on pushes to vespiary/** and vespiary-* branches.';
  for (const state of ['checking', 'approved', 'needs decision']) {
    assert.equal(statusReason({ state, reason }), reason);
  }
});
