import assert from 'node:assert/strict';
import { it } from 'node:test';

import {
  addOwner,
  addPasskey,
  createTestServices,
  createUpgradedServices,
} from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { control } from '../control.mjs';
import { grantReviews } from '../grant-reviews.mjs';
import { checkLandingChoice } from '../landing-decision.mjs';
import { lanes } from '../merge.mjs';
import { digest, laneFor } from '../policy.mjs';
import { processProject, tick } from '../processor.mjs';
import { laneWithPolicy, readLane, saveLane } from '../state.mjs';
import {
  activateGrant,
  entriesOf,
  lab,
  settle,
  subjects,
  submitAll,
} from './queue-lab.mjs';

/** @import {Lab} from './queue-lab.mjs' */
/** @import {Entry,Lane} from '../merge.mjs' */

const old = [['npm', 'test']];
const stricter = [['npm', 'run', 'gate']];
const perEntry = { checks: old, approvalMode: 'per-entry' };

/** @param {Lab} repo - Fixture
 * @param {object} policy - Queue settings to change */
async function configure({ p, t }, policy) {
  const { land } = /** @type {{land:object}} */ (p.providerOverrides);
  const project = await t.services.projects.update(p.id, {
    providerOverrides: { ...p.providerOverrides, land: { ...land, ...policy } },
  });
  Object.assign(p, project);
}

/** @param {Lab} repo - Fixture
 * @param {(entries:Entry[])=>void} change - Direct edit of the record */
async function patch({ ctx, p }, change) {
  const lane = await readLane(ctx, p);
  const next = structuredClone(lane);
  change(next.entries);
  await saveLane(ctx, lane, next);
}

/** @param {Lab} repo - Fixture
 * @param {string} id - Job
 * @returns {Promise<Entry>} Its entry */
async function entryOf(repo, id) {
  const entries = await entriesOf(repo);
  const entry = entries.get(id);
  assert.ok(entry, 'the queue lost the entry');
  return entry;
}

/** @param {Lab} repo - Fixture
 * @param {string} id - Checked entry */
async function approve(repo, id) {
  await addOwner(repo.t, 'owner');
  const { base, candidate } = await entryOf(repo, id);
  await control(
    repo.ctx,
    { action: 'approve', id, expected: base, candidate },
    'person:owner',
    true
  );
}

/** @param {Lab} repo - Fixture
 * @param {string} id - Entry
 * @param {string} state - What to wait for
 * @returns {Promise<void>}
 */
const reach = (repo, id, state) =>
  settle(repo, async () => {
    const entry = await entryOf(repo, id);
    return entry.state === state;
  });

it('keeps every entry and the history when the settings change', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, { checks: old });
  const { ctx, p } = repo;
  const ids = await submitAll(repo, ['landed', 'bad', 'open']);
  await reach(repo, ids.landed, 'landed');
  await patch(repo, entries => {
    const bad = entries.find(e => e.id === ids.bad);
    assert.ok(bad);
    Object.assign(bad, { state: 'failed', reason: 'New failures in checks 1' });
  });
  await control(ctx, { action: 'pause', id: p.id }, 'operator', true);
  for (const change of [
    { checks: stricter },
    { mergeMethod: 'rebase' },
    { approvalMode: 'per-entry' },
    { approvalHours: 2 },
    { waitForRequiredCI: true },
    { pauseOnRedBase: true },
    { allowBaselineFailures: false },
    { requireSignature: true },
  ]) {
    await configure(repo, change);
    const [lane] = await lanes(ctx);
    const states = Object.fromEntries(lane.entries.map(e => [e.id, e.state]));
    assert.deepEqual(
      states,
      { [ids.landed]: 'landed', [ids.bad]: 'failed', [ids.open]: 'waiting' },
      JSON.stringify(change)
    );
    assert.equal(lane.paused, true);
  }
  const keys = await t.services.kv.keys('merge.queue');
  assert.equal(keys.length, 1);
});

it('never lands an approval or a check result from before the change', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, perEntry);
  await addOwner(t, 'owner');
  const { ctx, p, jobs, serve } = repo;
  const ids = await submitAll(repo, ['one']);
  await reach(repo, ids.one, 'needs decision');
  const { decisionRef, candidate } = await entryOf(repo, ids.one);
  assert.ok(decisionRef && candidate);
  const card = await t.services.approvals.get(decisionRef);
  await approve(repo, ids.one);
  const before = await entryOf(repo, ids.one);
  assert.equal(before.state, 'approved');

  await configure(repo, { checks: stricter });
  const choice = 'Land tested commit';
  await assert.rejects(checkLandingChoice(ctx, card, choice, 'person:owner'), {
    message: 'Tested candidate changed',
  });
  const { state, approved } = await entryOf(repo, ids.one);
  assert.deepEqual(
    { state, approved },
    { state: 'waiting', approved: undefined }
  );
  await settle(repo, async () => {
    const entry = await entryOf(repo, ids.one);
    return entry.state === 'needs decision';
  });
  const entry = await entryOf(repo, ids.one);
  assert.match(String(entry.history), /queue settings changed/);
  for (const id of entry.checks ?? []) {
    const job = await jobs.get(id);
    assert.deepEqual(job.metadata.checks, stricter);
  }
  await processProject(ctx, p);
  await serve();
  const unchanged = await subjects(repo);
  assert.deepEqual(unchanged, ['base', 'target']);
  await approve(repo, ids.one);
  await reach(repo, ids.one, 'landed');
});

it('stops the workers of the old settings and ends a standing grant', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, { checks: old });
  const { ctx, p, jobs, serve } = repo;
  const ids = await submitAll(repo, ['one']);
  await processProject(ctx, p);
  await serve();
  await processProject(ctx, p);
  const { state, checks = [] } = await entryOf(repo, ids.one);
  assert.equal(state, 'checking');
  assert.equal(checks.length, 1);
  await control(ctx, { action: 'pause', id: p.id }, 'operator', true);
  await configure(repo, { checks: stricter });
  await processProject(ctx, p);
  for (const id of checks) {
    const job = await jobs.get(id);
    assert.equal(job.state, 'cancelled');
  }
  const lane = await readLane(ctx, p);
  assert.equal(lane.grant, undefined);
  await control(ctx, { action: 'resume', id: p.id }, 'operator', true);
  await reach(repo, ids.one, 'needs decision');
});

for (const batchSize of [1, 3]) {
  it(`lets nothing through when the settings change right before the push (batches of ${batchSize})`, async () => {
    await using t = await createTestServices();
    const repo = await lab(t, { checks: old, batchSize, batchWaitSeconds: 0 });
    const { ctx, p, hooks } = repo;
    const ids = await submitAll(repo, ['one', 'two']);
    let changed = false;
    hooks.authorize = async () => {
      if (!changed) {
        changed = true;
        const { land } = /** @type {{land:object}} */ (p.providerOverrides);
        await t.services.projects.update(p.id, {
          providerOverrides: {
            ...p.providerOverrides,
            land: { ...land, checks: stricter },
          },
        });
      }
    };
    await settle(repo, async () => changed);
    const unchanged = await subjects(repo);
    assert.deepEqual(unchanged, ['base', 'target']);
    const project = await t.services.projects.get(p.id);
    Object.assign(p, project);
    for (const id of Object.values(ids)) {
      const entry = await entryOf(repo, id);
      assert.equal(entry.state, 'waiting', entry.reason);
      assert.equal(entry.solo, undefined);
      assert.equal(entry.inFlight, undefined);
    }
    await control(ctx, { action: 'grant', id: p.id }, 'person:operator', true);
    // The grant covers only work reviewed after it.
    const first = await entryOf(repo, ids.one);
    assert.equal(first.approved, undefined);
  });
}

it('settles a push that was under way when the settings changed', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, { checks: old, mergeMethod: 'squash' });
  const { ctx, p, run } = repo;
  const ids = await submitAll(repo, ['one', 'two']);
  await reach(repo, ids.one, 'landing');
  const { candidate } = await entryOf(repo, ids.one);
  assert.ok(candidate);
  // The process stops between the push and the saved outcome.
  await patch(repo, entries => {
    const entry = entries.find(e => e.id === ids.one);
    assert.ok(entry);
    entry.inFlight = 'lost';
  });
  await run('update-ref', 'refs/heads/main', candidate);
  await configure(repo, { checks: stricter, mergeMethod: 'rebase' });
  const held = await entryOf(repo, ids.one);
  assert.equal(held.state, 'landing');
  await processProject(ctx, p);
  const landed = await entryOf(repo, ids.one);
  assert.equal(landed.state, 'landed', landed.reason);
  const waiting = await entryOf(repo, ids.two);
  assert.equal(waiting.state, 'waiting');
});

/** Store the queue like releases up to 0.3.0-rc.5, with the settings in the key.
 * @param {Lab} repo - Fixture
 * @returns {Promise<string>} That key */
async function downgrade({ ctx, p, t }) {
  const { kv } = t.services;
  const { key, formerKey } = await laneFor(ctx, p);
  const { terms: _terms, ...lane } = await kv.get('merge.queue', key);
  await kv.delete('merge.queue', key);
  await kv.set('merge.queue', formerKey, { ...lane, key: formerKey });
  return formerKey;
}

it('brings back the queues that earlier releases left behind', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, { checks: old });
  const { ctx, p } = repo;
  const { kv } = t.services;
  const ids = await submitAll(repo, [
    'landed',
    'open',
    'failed',
    'both',
    'again',
  ]);
  await reach(repo, ids.landed, 'landed');
  await reach(repo, ids.open, 'checking');
  const { checks = [] } = await entryOf(repo, ids.open);
  await patch(repo, entries => {
    for (const e of entries) {
      if ([ids.failed, ids.both, ids.again].includes(e.id)) {
        Object.assign(e, { state: 'failed', reason: 'Conflicts with main' });
      }
    }
  });
  const failures = { kind: 'merge.failure', jobId: ids.both };
  const raised = await t.services.eventsLog.hasFreshAlert(failures);
  assert.equal(raised, true);
  await downgrade(repo);

  await configure(repo, { checks: stricter });
  await control(ctx, { action: 'grant', id: p.id }, 'person:operator', true);
  await control(ctx, { action: 'add', id: ids.both }, 'owner', true);
  await control(ctx, { action: 'remove', id: ids.both }, 'owner', true);
  await control(ctx, { action: 'add', id: ids.again }, 'owner', true);
  await control(ctx, { action: 'pause', id: p.id }, 'operator', true);
  const { grant } = await readLane(ctx, p);
  await downgrade(repo);
  // Work for another remote of this project must stay out.
  const foreign = 'f'.repeat(64);
  const other = await t.services.queue.enqueue(
    { project: p.id, title: 'other', prompt: 'x' },
    { by: 'test' }
  );
  await t.store.run('UPDATE jobs SET metadata=? WHERE id=?', [
    JSON.stringify({ mergeSource: digest('https://example.org/other.git') }),
    other.id,
  ]);
  const { entries } = await readLane(ctx, p);
  assert.deepEqual(entries, []);
  await kv.set('merge.queue', foreign, {
    project: p.id,
    name: 'demo',
    base: 'main',
    key: foreign,
    paused: false,
    entries: [{ ...checks, id: other.id, state: 'waiting', depends: [] }],
  });

  const [empty] = await lanes(ctx);
  assert.equal(empty.entries.length, 0);
  await tick(ctx);
  const seen = await entriesOf(repo);
  assert.equal(seen.size, 5);
  assert.equal(seen.get(ids.landed)?.state, 'landed');
  assert.equal(seen.get(ids.open)?.state, 'waiting');
  assert.equal(seen.get(ids.failed)?.state, 'failed');
  assert.equal(seen.get(ids.both)?.state, 'removed');
  assert.equal(seen.get(ids.again)?.state, 'waiting');
  // Its alert is still open and closes with the entry.
  assert.equal(seen.get(ids.again)?.alerted, 'conflict');
  const asking = await t.services.eventsLog.hasFreshAlert(failures);
  assert.equal(asking, false);
  for (const id of checks) {
    const job = await repo.jobs.get(id);
    assert.equal(job.state, 'cancelled');
  }
  /** @type {Lane} */
  const lane = await readLane(ctx, p);
  assert.equal(lane.paused, true);
  // More counts for a grant than that release counted, here the review that is off.
  assert.ok(grant);
  assert.equal(lane.grant, undefined);
  const keys = await kv.keys('merge.queue');
  assert.deepEqual(keys, [foreign, lane.key].toSorted());
  await tick(ctx);
  const again = await entriesOf(repo);
  assert.equal(again.size, 5);
});

it('keeps what somebody decided before the queue of an earlier release was back', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, { checks: old });
  const { ctx, p } = repo;
  const ids = await submitAll(repo, ['open']);
  const decide = (/** @type {any} */ action) =>
    control(ctx, { action, id: p.id }, 'person:operator', true);
  await decide('grant');
  await decide('pause');
  await downgrade(repo);

  await decide('resume');
  await decide('revoke');
  await tick(ctx);
  const lane = await readLane(ctx, p);
  assert.equal(lane.paused, false);
  assert.equal(lane.grant, undefined);
  assert.ok(lane.entries.some(e => e.id === ids.open));

  // Without a new decision, the earlier ones count.
  await decide('pause');
  await decide('grant');
  const former = await downgrade(repo);
  // 0.3 kept the choice in the queue. Now it is a setting of the project,
  // and a stored one would win over it.
  const { kv } = t.services;
  const left = await kv.get('merge.queue', former);
  await kv.set('merge.queue', former, { ...left, automatic: false });
  await decide('automatic');
  await tick(ctx);
  const back = await readLane(ctx, p);
  assert.equal(back.paused, true);
  assert.equal(back.automatic, undefined);
  // The grant of that release ends: it did not count the review that is off here.
  assert.equal(back.grant, undefined);
  const [shown] = await lanes(ctx);
  assert.equal(shown.automatic, true);
});

for (const batch of [false, true]) {
  it(`trusts a later landing over an uncertain push in a queue left behind (${batch ? 'batch' : 'single'})`, async () => {
    await using t = await createTestServices();
    const repo = await lab(t, {
      checks: old,
      batchSize: batch ? 2 : 1,
      batchWaitSeconds: 0,
    });
    const { ctx, p } = repo;
    const ids = await submitAll(repo, ['one', 'two']);
    await reach(repo, ids.one, 'landing');
    const { batch: together } = await entryOf(repo, ids.one);
    assert.equal(together?.ids.length, batch ? 2 : undefined);
    const before = await readLane(ctx, p);
    const uncertain = structuredClone(before);
    for (const e of uncertain.entries) {
      if (batch || e.id === ids.one) {
        Object.assign(e, { state: 'unknown: verify', reason: 'Unknown' });
      }
    }
    await saveLane(ctx, before, { ...uncertain, paused: true });
    await downgrade(repo);

    await configure(repo, { checks: stricter, batchSize: 1 });
    await control(ctx, { action: 'grant', id: p.id }, 'person:operator', true);
    await control(ctx, { action: 'add', id: ids.one }, 'owner', true);
    await reach(repo, ids.one, 'landed');
    await downgrade(repo);

    await tick(ctx);
    const landed = await entryOf(repo, ids.one);
    assert.equal(landed.state, 'landed', landed.reason);
    const { paused } = await readLane(ctx, p);
    assert.equal(paused, false);
    await control(ctx, { action: 'grant', id: p.id }, 'person:operator', true);
    await settle(repo, async () => {
      const two = await entryOf(repo, ids.two);
      return ['landed', 'needs decision'].includes(two.state);
    });
    const two = await entryOf(repo, ids.two);
    assert.ok(['landed', 'needs decision'].includes(two.state), two.reason);
  });
}

it('keeps an uncertain push that is newer than the landing', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, { checks: old });
  const { ctx } = repo;
  const ids = await submitAll(repo, ['one']);
  await reach(repo, ids.one, 'landed');
  const terms = await downgrade(repo);
  await configure(repo, { checks: stricter });
  const { kv } = t.services;
  const lane = await kv.get('merge.queue', terms);
  const { formerKey: key } = await laneFor(ctx, repo.p);
  await kv.set('merge.queue', key, {
    ...lane,
    key,
    entries: lane.entries.map((/** @type {Entry} */ e) => ({
      ...e,
      state: 'unknown: verify',
    })),
  });
  await tick(ctx);
  const { state } = await entryOf(repo, ids.one);
  assert.equal(state, 'unknown: verify');
});

it('keeps a grant given while a pass still ran under the old settings', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, { checks: old });
  const { ctx, p } = repo;
  await submitAll(repo, ['one']);
  await control(ctx, { action: 'revoke', id: p.id }, 'operator', true);
  const read = await readLane(ctx, p);
  await configure(repo, { checks: stricter });
  await control(ctx, { action: 'grant', id: p.id }, 'person:operator', true);
  const next = structuredClone(read);
  next.entries[0].reason = 'Written by the older pass';
  await assert.rejects(saveLane(ctx, read, next), { message: 'Queue changed' });
  const { grant } = await readLane(ctx, p);
  assert.equal(grant?.actor, 'person:operator');
});

it('keeps an open decision when only the update moved the queue', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, perEntry);
  await addOwner(t, 'owner');
  const { ctx } = repo;
  const ids = await submitAll(repo, ['one']);
  await reach(repo, ids.one, 'needs decision');
  await downgrade(repo);
  await tick(ctx);
  const { decisionRef, state } = await entryOf(repo, ids.one);
  assert.equal(state, 'needs decision');
  const card = await t.services.approvals.get(String(decisionRef));
  const valid = await checkLandingChoice(
    ctx,
    card,
    'Land tested commit',
    'person:owner'
  );
  assert.deepEqual(valid, { lands: true, own: false, allowed: true });
});

it('withdraws a landing request that no queue knows', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, perEntry);
  const { ctx, p } = repo;
  const { approvals, kv } = t.services;
  const ids = await submitAll(repo, ['one', 'two']);
  await reach(repo, ids.one, 'needs decision');
  const kept = await entryOf(repo, ids.one);
  // The same queue as an older release goes on with it: it asks again.
  const { key } = await readLane(ctx, p);
  const lane = await kv.get('merge.queue', key);
  const terms = await downgrade(repo);
  const stored = await kv.get('merge.queue', terms);
  const older = structuredClone(stored);
  const [entry] = older.entries;
  const asked = await approvals.createDecision(
    {
      title: 'Land reviewed work',
      context: 'Asked by an older release.',
      options: [
        {
          label: 'Land tested commit',
          consequence: 'Land it.',
          action: { type: 'land', workItem: entry.id, sha: entry.candidate },
        },
        { label: 'Keep parked', consequence: 'Leave it.' },
      ],
      work_ref: entry.id,
      default: 'Keep parked',
    },
    {
      by: 'merge-queue',
      key: 'land:older',
      landing: { key: 'older', base: 'main', quoted: false },
    }
  );
  entry.decisionRef = asked.ref;
  await kv.set('merge.queue', terms, older);
  await kv.set('merge.queue', key, lane);
  const before = await approvals.pending();
  assert.equal(before.length, 2);

  await tick(ctx);
  const open = await approvals.pending();
  assert.deepEqual(
    open.map(({ ref }) => ref),
    [kept.decisionRef]
  );
  const { state } = await approvals.get(asked.ref);
  assert.equal(state, 'cancelled');
});

for (const approvalMode of ['standing', 'automatic']) {
  it(`covers exactly the waiting reviews confirmed for ${approvalMode} landing`, async () => {
    await using t = await createTestServices();
    const repo = await lab(t, perEntry);
    const { ctx, p } = repo;
    await configure(repo, { approvalMode, checks: [], requiredChecks: [] });
    const [empty] = await lanes(ctx);
    const { one } = await submitAll(repo, ['one']);
    t.clock.advance(1000);
    const owner = 'person:operator';
    const passkey = await addPasskey(t.services, 'operator');
    const command = /** @type {const} */ ({ action: 'grant', id: p.id });
    const grant = { ...command, passkey };
    await assert.rejects(control(ctx, grant, owner, true), /Refresh/);
    await assert.rejects(
      control(
        ctx,
        { ...grant, includeWaiting: true, scope: empty.waitingScope },
        owner,
        true
      ),
      /Refresh/
    );
    await control(ctx, { ...grant, scope: empty.scope }, owner, true);
    await reach(repo, one, 'needs decision');
    const [lane] = await lanes(ctx);
    assert.match(String(lane.entries[0].grantReason), /Reviewed before/);
    assert.equal(lane.entries[0].grantReview, 'waiting');
    await control(
      ctx,
      { ...grant, includeWaiting: true, scope: lane.waitingScope },
      owner,
      true
    );
    const [included] = await lanes(ctx);
    assert.equal(included.entries[0].grantReview, 'covered');
    assert.equal(included.entries[0].grantReason, undefined);
    if (approvalMode === 'automatic') {
      t.clock.advance(169 * 3600000);
    }
    let hostRead = false;
    repo.hooks.required = async () => {
      hostRead = true;
      return true;
    };
    await settle(repo);
    const landed = await entryOf(repo, one);
    assert.equal(landed.state, 'landed', landed.reason);
    assert.equal(hostRead, true);
    await control(ctx, { action: 'revoke', id: p.id }, owner, true);
    const after = await readLane(ctx, p);
    assert.equal(after.grant, undefined);
  });
}
for (const includeWaiting of [true, false]) {
  it(`reconsiders a selected landing when a replacement grant ${includeWaiting ? 'includes' : 'excludes'} waiting work`, async () => {
    await using t = await createTestServices();
    const repo = await lab(t, perEntry);
    const { ctx, p } = repo;
    await addOwner(t, 'second');
    await configure(repo, { approvalMode: 'automatic', requiredChecks: [] });
    const grant = /** @type {const} */ ({ action: 'grant', id: p.id });
    const passkey = await addPasskey(t.services, 'operator');
    const second = await addPasskey(t.services, 'second');
    const [initial] = await lanes(ctx);
    await control(
      ctx,
      { ...grant, scope: initial.scope, passkey },
      'person:operator',
      true
    );
    const { one } = await submitAll(repo, ['one']);
    await reach(repo, one, 'landing');
    const selected = await entryOf(repo, one);
    assert.equal(selected.actor, 'person:operator');

    t.clock.advance(1000);
    const [visible] = await lanes(ctx);
    assert.equal(visible.entries[0].grantReview, 'covered');
    await control(
      ctx,
      {
        ...grant,
        includeWaiting,
        scope: includeWaiting ? visible.waitingScope : visible.scope,
        passkey: second,
      },
      'person:second',
      true
    );
    await processProject(ctx, p);
    await processProject(ctx, p);

    const entry = await entryOf(repo, one);
    assert.equal(
      entry.state,
      includeWaiting ? 'landed' : 'needs decision',
      entry.reason
    );
    assert.equal(entry.candidate, selected.candidate);
    assert.equal(entry.actor, includeWaiting ? 'person:second' : undefined);
    const tip = await repo.run('rev-parse', 'main');
    assert.equal(tip, includeWaiting ? selected.candidate : selected.base);
  });
}

it('checks the selected names again before a push and stops on revocation', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, perEntry);
  const { ctx, p } = repo;
  await configure(repo, {
    approvalMode: 'automatic',
    requiredChecks: ['test'],
  });
  const passkey = await addPasskey(t.services, 'operator');
  const [initial] = await lanes(ctx);
  await control(
    ctx,
    { action: 'grant', id: p.id, scope: initial.scope, passkey },
    'person:operator',
    true
  );
  const { one } = await submitAll(repo, ['one']);
  let green = true;
  ctx.requiredChecks = async () => async (sha, named, selected) => {
    assert.equal(named, true);
    assert.deepEqual(selected, ['test']);
    assert.match(sha, /^[a-f0-9]{40}$/);
    return green;
  };
  await reach(repo, one, 'landing');
  green = false;
  await processProject(ctx, p);
  const held = await entryOf(repo, one);
  assert.equal(held.state, 'needs decision');
  await control(ctx, { action: 'revoke', id: p.id }, 'person:operator', true);
  green = true;
  await processProject(ctx, p);
  const waiting = await entryOf(repo, one);
  assert.equal(waiting.state, 'needs decision');
  const tips = await subjects(repo);
  assert.deepEqual(tips, ['base', 'target']);
});

it('stops a selected automatic landing when revoked during final verification', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, perEntry);
  const { ctx, p } = repo;
  await configure(repo, { approvalMode: 'automatic', requiredChecks: [] });
  const passkey = await addPasskey(t.services, 'operator');
  const [visible] = await lanes(ctx);
  await control(
    ctx,
    { action: 'grant', id: p.id, scope: visible.scope, passkey },
    'person:operator',
    true
  );
  const { one } = await submitAll(repo, ['one']);
  await reach(repo, one, 'landing');
  repo.hooks.authorize = async () => {
    await control(ctx, { action: 'revoke', id: p.id }, 'person:operator', true);
  };
  await processProject(ctx, p);
  const lane = await readLane(ctx, p);
  assert.equal(lane.grant, undefined);
  assert.equal(lane.entries[0].state, 'needs decision');
  assert.equal(lane.entries[0].inFlight, undefined);
  const tips = await subjects(repo);
  assert.deepEqual(tips, ['base', 'target']);
});

/** @param {Lab} repo - Queue fixture
 * @param {() => Promise<void>} restore - Change and restore without a worker pass
 * @param {boolean} final - Make the change during push verification */
async function checkRestoration(repo, restore, final) {
  const { ctx, p } = repo;
  const passkey = await addPasskey(ctx.services, 'operator');
  const [visible] = await lanes(ctx);
  await control(
    ctx,
    { action: 'grant', id: p.id, scope: visible.scope, passkey },
    'person:operator',
    true
  );
  if (!final) {
    await restore();
  }
  const { one } = await submitAll(repo, ['one']);
  if (final) {
    await reach(repo, one, 'landing');
    repo.hooks.authorize = restore;
    await processProject(ctx, p);
    delete repo.hooks.authorize;
  }
  const [current] = await lanes(ctx);
  assert.equal(current.grant, undefined);
  await reach(repo, one, 'needs decision');
  const entry = await entryOf(repo, one);
  assert.equal(entry.state, 'needs decision', entry.reason);
  assert.equal(entry.inFlight, undefined);
  const tips = await subjects(repo);
  assert.deepEqual(tips, ['base', 'target']);

  const [waiting] = await lanes(ctx);
  await control(
    ctx,
    {
      action: 'grant',
      id: p.id,
      includeWaiting: true,
      scope: waiting.waitingScope,
      passkey,
    },
    'person:operator',
    true
  );
  // Round limits do not affect landing while automatic triage is off.
  await ctx.services.settings.update('swarm', { review: { softLimit: 3 } });
  await settle(repo);
  const landed = await entryOf(repo, one);
  assert.equal(landed.state, 'landed', landed.reason);
}

it('restoring inherited rules cannot revive automatic landing', async test => {
  for (const [name, changed, restored] of /** @type {const} */ ([
    [
      'triage',
      { review: { autoShipWhenTriaged: true } },
      { review: { autoShipWhenTriaged: false } },
    ],
    ['review', { review: { enabled: true } }, { review: { enabled: false } }],
    [
      'repair',
      { mergeQueue: { repair: { models: ['claude'] } } },
      { mergeQueue: { repair: { models: [] } } },
    ],
  ])) {
    for (const final of [false, true]) {
      await test.test(
        `${name} ${final ? 'before push' : 'between passes'}`,
        async () => {
          await using t = await createTestServices();
          const repo = await lab(t, perEntry);
          const { p } = repo;
          await t.services.settings.update('swarm', {
            review: { enabled: false },
          });
          const updated = await t.services.projects.update(p.id, {
            providerOverrides: { ...p.providerOverrides, review: {} },
          });
          Object.assign(p, updated);
          await configure(repo, {
            approvalMode: 'automatic',
            autoLandAfterRepair: true,
            requiredChecks: [],
          });
          await checkRestoration(
            repo,
            async () => {
              await t.services.settings.update('swarm', changed);
              await t.services.settings.update('swarm', restored);
            },
            final
          );
        }
      );
    }
  }
});

it('restoring the approval rule of the instance cannot revive automatic landing', async test => {
  for (const final of [false, true]) {
    await test.test(final ? 'before push' : 'between passes', async () => {
      await using t = await createTestServices();
      const repo = await lab(t, perEntry);
      await configure(repo, { approvalMode: 'automatic', requiredChecks: [] });
      await checkRestoration(
        repo,
        async () => {
          const { settings } = t.services;
          await settings.update('landing', { countOwnApprovals: false });
          await settings.update(
            'landing',
            { countOwnApprovals: true },
            { confirmLoosening: async () => {} }
          );
        },
        final
      );
    });
  }
});

/** Automatic landing as release 0.1.2 stored it.
 * @param {Lab} repo - Queue fixture
 * @returns {Promise<Lane>} The queue under that grant */
async function earlierGrant(repo) {
  const { ctx, p } = repo;
  await configure(repo, { approvalMode: 'automatic', requiredChecks: [] });
  await activateGrant(repo);
  const stored = await readLane(ctx, p);
  const { grant } = stored;
  assert.ok(grant);
  const { passkey, rules, ...earlier } = grant;
  assert.ok(passkey && rules);
  const lane = { ...stored, grant: earlier };
  await saveLane(ctx, stored, lane);
  return lane;
}

for (const work of [true, false]) {
  it(`ends automatic landing from 0.1.2, which names no passkey, and tells the owner (${work ? 'with' : 'without'} waiting work)`, async () => {
    await using t = await createUpgradedServices();
    const repo = await lab(t, perEntry);
    const { ctx, p } = repo;
    const stored = await earlierGrant(repo);
    assert.equal(stored.grant?.automatic, true);
    const names = work ? ['one'] : [];
    const { one = '' } = await submitAll(repo, names);
    const told = () =>
      t
        .eventsOf('alert')
        .filter(({ data }) => data.kind === 'merge.grant-ended');

    if (work) {
      await reach(repo, one, 'needs decision');
    }
    await processProject(ctx, p);
    await processProject(ctx, p);

    const ended = await readLane(ctx, p);
    assert.equal(ended.grant, undefined);
    const [alert, ...again] = told();
    assert.match(String(alert?.data.text), /has to turn it on again/);
    assert.deepEqual(again, []);
    const tips = await subjects(repo);
    assert.deepEqual(tips, ['base', 'target']);
    const query = { kind: 'merge.grant-ended', projectId: p.id };
    const asks = await t.services.eventsLog.hasFreshAlert(query);
    assert.equal(asks, true);

    const passkey = await addPasskey(t.services, 'operator');
    const [lane] = await lanes(ctx);
    const scope = lane.waitingScope;
    const grant = /** @type {const} */ ({ action: 'grant', id: p.id });
    const command = { ...grant, includeWaiting: true, scope, passkey };
    await control(ctx, command, 'person:operator', true);
    const answered = await t.services.eventsLog.hasFreshAlert(query);
    assert.equal(answered, false);
    if (work) {
      await settle(repo);
      const landed = await entryOf(repo, one);
      assert.equal(landed.state, 'landed', landed.reason);
    }
  });
}

it('restoring ownership cannot revive a landing grant', async test => {
  for (const approvalMode of ['standing', 'automatic']) {
    for (const final of [false, true]) {
      await test.test(
        `${approvalMode} ${final ? 'before push' : 'between passes'}`,
        async () => {
          await using t = await createTestServices();
          const repo = await lab(t, perEntry);
          await addOwner(t, 'second');
          await configure(repo, { approvalMode, requiredChecks: [] });
          await checkRestoration(
            repo,
            async () => {
              await t.services.people.update('operator', { roles: ['member'] });
              await t.services.people.update('operator', { roles: ['owner'] });
            },
            final
          );
        }
      );
    }
  }
});

it('records when a merge state changes and keeps the time through other edits', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, perEntry);
  const { timed } = await submitAll(repo, ['timed']);
  const queued = await entryOf(repo, timed);
  assert.equal(queued.stateAt, t.clock.now());

  t.clock.advance(1000);
  await reach(repo, timed, 'needs decision');
  const approval = await entryOf(repo, timed);
  assert.equal(approval.stateAt, t.clock.now());
  assert.equal(approval.reviewedAt, queued.reviewedAt);

  t.clock.advance(1000);
  await patch(repo, ([e]) => {
    e.reason = 'Waiting for an owner';
  });
  const edited = await entryOf(repo, timed);
  assert.equal(edited.stateAt, approval.stateAt);
});
for (const driver of DRIVERS) {
  for (const approvalMode of ['standing', 'automatic']) {
    it(`excludes a continuation with an unselectable earlier review for ${approvalMode} landing on ${driver}`, async () => {
      await using t = await createTestServices({ driver });
      const repo = await lab(t, perEntry);
      const { ctx, p, work, commit, submit, review } = repo;
      await configure(repo, { approvalMode });
      const { first } = await submitAll(repo, ['first']);
      await work('switch', '-q', 'first');
      const head = await work('rev-parse', 'HEAD');
      await commit('more', { more: 'more\n' });
      const next = await submit(head, first);
      await review(next);

      const actor = 'person:operator';
      const [snapshot] = await lanes(ctx);
      const { lane, policy } = await laneWithPolicy(ctx, p, snapshot.base);
      assert.equal(
        lane.entries.find(entry => entry.id === first)?.supersededBy,
        next.id
      );
      const choices = await grantReviews(ctx, lane, actor, policy);
      assert.deepEqual(
        choices.map(entry => entry.id),
        [next.id]
      );
      const [choice] = choices;
      assert.match(
        String(choice.reason),
        /carries an earlier review that cannot be included/
      );
      const passkey = await addPasskey(t.services, 'operator');
      const input = {
        action: /** @type {const} */ ('grant'),
        id: p.id,
        includeWaiting: true,
        scope: snapshot.waitingScope,
        passkey,
      };
      await assert.rejects(
        control(ctx, { ...input, reviewKeys: [choice.key] }, actor, true),
        /Waiting reviews changed/
      );
      await control(ctx, input, actor, true);
      const saved = await readLane(ctx, p);
      assert.deepEqual(saved.grant?.covered, []);
      assert.deepEqual(saved.grant?.excluded, [choice.key]);
    });
  }

  it(`rejects a stale waiting selection after a later review asks for changes on ${driver}`, async () => {
    await using t = await createTestServices({ driver });
    const repo = await lab(t, perEntry);
    const { ctx, p } = repo;
    await configure(repo, { approvalMode: 'automatic', checks: [] });
    const { one } = await submitAll(repo, ['one']);
    const before = await repo.run('rev-parse', 'main');
    const [snapshot] = await lanes(ctx);
    const { lane, policy } = await laneWithPolicy(ctx, p, snapshot.base);
    const actor = 'person:operator';
    const [choice] = await grantReviews(ctx, lane, actor, policy);
    assert.equal(choice.reason, undefined);
    const head = lane.entries[0].head;
    await repo.review(
      { id: one, head },
      'CHANGES REQUESTED\nBLOCKER: Broken save'
    );

    const [rejected] = await grantReviews(ctx, lane, actor, policy);
    assert.equal(rejected.reason, 'A later review asked for changes.');
    const passkey = await addPasskey(t.services, 'operator');
    const input = {
      action: /** @type {const} */ ('grant'),
      id: p.id,
      includeWaiting: true,
      scope: snapshot.waitingScope,
      passkey,
    };
    await assert.rejects(
      control(ctx, { ...input, reviewKeys: [choice.key] }, actor, true),
      /Waiting reviews changed/
    );
    await control(ctx, input, actor, true);
    const granted = await readLane(ctx, p);
    assert.deepEqual(granted.grant?.covered, []);
    await settle(repo);
    const tip = await repo.run('rev-parse', 'main');
    assert.equal(tip, before);
  });

  it(`keeps an unticked review out of a grant even at the grant timestamp on ${driver}`, async () => {
    await using t = await createTestServices({ driver });
    const repo = await lab(t, perEntry);
    const { ctx, p } = repo;
    await configure(repo, { approvalMode: 'automatic', checks: [] });
    const { one } = await submitAll(repo, ['one']);
    const before = await repo.run('rev-parse', 'main');
    await patch(repo, entries => {
      for (const entry of entries) {
        entry.reviewedAt = t.clock.now();
      }
    });
    const [snapshot] = await lanes(ctx);
    const { lane, policy } = await laneWithPolicy(ctx, p, snapshot.base);
    const actor = 'person:operator';
    const reviews = await grantReviews(ctx, lane, actor, policy);
    const [unchecked] = reviews;
    assert.equal(unchecked.reason, undefined);
    const passkey = await addPasskey(t.services, 'operator');
    await control(
      ctx,
      {
        action: 'grant',
        id: p.id,
        includeWaiting: true,
        scope: snapshot.waitingScope,
        reviewKeys: [],
        passkey,
      },
      actor,
      true
    );
    const granted = await readLane(ctx, p);
    assert.deepEqual(granted.grant?.covered, []);
    assert.deepEqual(granted.grant?.excluded, [unchecked.key]);
    await reach(repo, one, 'needs decision');
    const [visible] = await lanes(ctx);
    assert.match(
      String(visible.entries[0].grantReason),
      /excluded from the grant/
    );
    const tip = await repo.run('rev-parse', 'main');
    assert.equal(tip, before);
  });

  it(`stops covered waiting work when a later review rejects it before the push on ${driver}`, async () => {
    await using t = await createTestServices({ driver });
    const repo = await lab(t, perEntry);
    const { ctx, p } = repo;
    await configure(repo, { approvalMode: 'automatic', checks: [] });
    const { one } = await submitAll(repo, ['one']);
    const before = await repo.run('rev-parse', 'main');
    const [snapshot] = await lanes(ctx);
    const { lane, policy } = await laneWithPolicy(ctx, p, snapshot.base);
    const actor = 'person:operator';
    const [choice] = await grantReviews(ctx, lane, actor, policy);
    const passkey = await addPasskey(t.services, 'operator');
    await control(
      ctx,
      {
        action: 'grant',
        id: p.id,
        includeWaiting: true,
        scope: snapshot.waitingScope,
        reviewKeys: [choice.key],
        passkey,
      },
      actor,
      true
    );
    await reach(repo, one, 'landing');
    repo.hooks.authorize = async () => {
      delete repo.hooks.authorize;
      await repo.review(
        { id: one, head: lane.entries[0].head },
        'CHANGES REQUESTED\nBLOCKER: Broken save'
      );
    };
    await processProject(ctx, p);
    assert.equal(repo.hooks.authorize, undefined);
    const tip = await repo.run('rev-parse', 'main');
    assert.equal(tip, before);
  });

  it(`keeps an unticked commit out of a grant after another review of it on ${driver}`, async () => {
    await using t = await createTestServices({ driver });
    const repo = await lab(t, perEntry);
    const { ctx, p } = repo;
    await configure(repo, { approvalMode: 'automatic', checks: [] });
    const { one } = await submitAll(repo, ['one']);
    const before = await repo.run('rev-parse', 'main');
    const [snapshot] = await lanes(ctx);
    const passkey = await addPasskey(t.services, 'operator');
    const input = {
      action: /** @type {const} */ ('grant'),
      id: p.id,
      includeWaiting: true,
      scope: snapshot.waitingScope,
      reviewKeys: [],
      passkey,
    };
    await control(ctx, input, 'person:operator', true);
    const [{ head }] = snapshot.entries;
    t.clock.advance(60_000);
    await repo.review({ id: one, head });
    await reach(repo, one, 'needs decision');
    const [visible] = await lanes(ctx);
    assert.match(
      String(visible.entries[0].grantReason),
      /excluded from the grant/
    );
    const tip = await repo.run('rev-parse', 'main');
    assert.equal(tip, before);
  });

  it(`covers work nobody could tick once a later review approves it on ${driver}`, async () => {
    await using t = await createTestServices({ driver });
    const repo = await lab(t, perEntry);
    const { ctx, p } = repo;
    await configure(repo, { approvalMode: 'automatic', checks: [] });
    const { one } = await submitAll(repo, ['one']);
    const [{ entries }] = await lanes(ctx);
    const [{ head }] = entries;
    await repo.review({ id: one, head }, 'CHANGES REQUESTED');
    const [asked] = await lanes(ctx);
    const { lane, policy } = await laneWithPolicy(ctx, p, asked.base);
    const [choice] = await grantReviews(ctx, lane, 'person:operator', policy);
    assert.equal(choice.reason, 'A newer review superseded this approval.');
    const [snapshot] = await lanes(ctx);
    const passkey = await addPasskey(t.services, 'operator');
    await control(
      ctx,
      {
        action: 'grant',
        id: p.id,
        includeWaiting: true,
        scope: snapshot.waitingScope,
        passkey,
      },
      'person:operator',
      true
    );
    t.clock.advance(60_000);
    await repo.review({ id: one, head });
    await reach(repo, one, 'landed');
  });

  for (const ticked of [false, true]) {
    it(`${ticked ? 'covers a commit ticked' : 'keeps a commit left unticked out'} when a grant is renewed on ${driver}`, async () => {
      await using t = await createTestServices({ driver });
      const repo = await lab(t, perEntry);
      const { ctx, p } = repo;
      await configure(repo, { approvalMode: 'standing', checks: [] });
      const { one } = await submitAll(repo, ['one']);
      const passkey = await addPasskey(t.services, 'operator');
      /**
       * @param {boolean} includeWaiting - Cover the waiting work too
       * @param {string[]} [reviewKeys] - The reviews left ticked
       */
      const grant = async (includeWaiting, reviewKeys) => {
        const [snapshot] = await lanes(ctx);
        await control(
          ctx,
          {
            action: 'grant',
            id: p.id,
            includeWaiting,
            scope: includeWaiting ? snapshot.waitingScope : snapshot.scope,
            reviewKeys,
            passkey,
          },
          'person:operator',
          true
        );
      };
      await grant(true, []);
      t.clock.advance(60_000);
      // Twice: the list outlasts more than one renewal.
      await grant(false);
      await grant(ticked);
      const [{ entries }] = await lanes(ctx);
      const [{ head }] = entries;
      if (ticked) {
        await reach(repo, one, 'landed');
        return;
      }
      t.clock.advance(60_000);
      await repo.review({ id: one, head });
      const reviewed = t.clock.now();
      await settle(repo, async () => {
        const entry = await entryOf(repo, one);
        return (
          entry.reviewedAt === reviewed && entry.state === 'needs decision'
        );
      });
      const [visible] = await lanes(ctx);
      assert.match(
        String(visible.entries[0].grantReason),
        /excluded from the grant/
      );
    });
  }
}
