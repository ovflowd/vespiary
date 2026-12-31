import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

import { adoptQueues, saveControl } from '../adoption.mjs';
import { digest, laneFor, policyFor } from '../policy.mjs';
import { readLane } from '../state.mjs';

/** @import {TestServices} from '#test/types.d.ts' */
/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Project} from '#services/types.d.ts' */

const ns = 'merge.queue';
const hour = 3_600_000;
const standing = { approvalMode: 'standing', approvalHours: 100 };
const sha = (/** @type {string} */ letter) => letter.repeat(40);

/** @param {TestServices} t - Scratch services
 * @returns {ModuleContext} The same as a queue sees them */
const contextOf = t =>
  /** @type {ModuleContext} */ (/** @type {unknown} */ (t));

/** @param {TestServices} t - Scratch services
 * @param {Record<string,unknown>} overrides - Queue settings of the project
 * @returns {Promise<Project>}
 */
const projectWith = (t, overrides) =>
  t.services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: 'https://example.test/o/demo.git',
    defaultBranch: 'main',
    pushBranches: true,
    providerOverrides: {
      // As on an upgraded installation, which alone has older grants.
      mergeQueue: { enabled: true, gateRepairAttempts: 0, ...overrides },
    },
  });

/** The settings that every release counted for a queue.
 * @param {ModuleContext} ctx - Settings
 * @param {Project} p - Project
 * @returns {Promise<{ policy: Awaited<ReturnType<typeof policyFor>>; values: (string | number | boolean | string[][])[]; }>}
 */
async function pinned(ctx, p) {
  const policy = await policyFor(ctx, p);
  return {
    policy,
    values: [
      'pinned-v1',
      p.id,
      p.source,
      'main',
      policy.requireSignature,
      policy.checks,
      policy.mergeMethod,
      policy.allowBaselineFailures,
      policy.waitForRequiredCI,
      policy.pauseOnRedBase,
      policy.approvalMode,
      policy.approvalHours,
    ],
  };
}

/** The key that releases up to 0.3.0-rc.5 stored the queue in use under.
 * @param {ModuleContext} ctx - Settings
 * @param {Project} p - Project
 * @returns {Promise<string>}
 */
async function keyOfRc5(ctx, p) {
  const { values } = await pinned(ctx, p);
  return digest(JSON.stringify(values));
}

/** The terms that 0.3.0-rc.7 stored with a queue whose generators are the
 * shipped ones.
 * @param {ModuleContext} ctx - Settings
 * @param {Project} p - Project
 * @returns {Promise<string>}
 */
async function termsOfRc7(ctx, p) {
  const { policy, values } = await pinned(ctx, p);
  /** @type {[string,unknown][]} */
  const neutral = [
    ['autoLandAfterRepair', false],
    ['requireLightweightReview', true],
    ['gateRepairAttempts', 0],
    ['repairModels', []],
  ];
  const settings = /** @type {Record<string,unknown>} */ (policy);
  const counted = neutral.filter(
    ([name, off]) => JSON.stringify(settings[name]) !== JSON.stringify(off)
  );
  const record = Object.fromEntries(
    counted.map(([name]) => [name, settings[name]])
  );
  return digest(
    JSON.stringify(
      policy.approvalMode === 'standing' && counted.length
        ? [...values, record]
        : values
    )
  );
}

/** @param {TestServices} t - Scratch services
 * @param {Project} p - Project
 * @returns {Promise<string>} A job whose work was pushed to the project's remote */
async function work(t, p) {
  const job = await t.services.queue.enqueue(
    { project: p.id, title: 'Work', prompt: 'Do it' },
    { by: 'person:someone' }
  );
  await t.store.run('UPDATE jobs SET metadata=? WHERE id=?', [
    JSON.stringify({ mergeSource: digest(p.source) }),
    job.id,
  ]);
  return job.id;
}

/** @param {string} id - Job
 * @param {Record<string,unknown>} extra - State of the entry
 * @returns {{ id: string; author: string; people: never[]; head: string; review: string; priority: number; depends: never[]; }}
 */
const entry = (id, extra) => ({
  id,
  author: 'person:someone',
  people: [],
  head: sha('a'),
  review: 'j_review',
  priority: 0,
  depends: [],
  ...extra,
});

/**
 * @param {number} now - Current time
 * @returns {{ actor: string; since: number; until: number; }}
 */
const grantAt = now => ({
  actor: 'person:p_owner',
  since: now - 20 * hour,
  until: now + 50 * hour,
});

const rows = /** @type {const} */ ([
  ['with standing approval as shipped', standing],
  ['with check repairs', { ...standing, gateRepairAttempts: 5 }],
  [
    'with autoland after a repair and conflict repairs off',
    { ...standing, autoLandAfterRepair: false, conflicts: false },
  ],
  ['with approval per entry', { maxRepairAttempts: 0 }],
]);
for (const [label, overrides] of rows) {
  it(`keeps the grant and the open work of a queue that 0.3.0-rc.7 stored ${label}`, async () => {
    await using t = await createTestServices();
    const ctx = contextOf(t);
    const p = await projectWith(t, overrides);
    const now = t.clock.now();
    const id = await work(t, p);
    const { key } = await laneFor(ctx, p);
    const terms = await termsOfRc7(ctx, p);
    const approved = {
      state: 'approved',
      reviewedAt: now,
      base: sha('c'),
      candidate: sha('b'),
      approved: 'person:p_owner',
      approvedBase: sha('c'),
      approvedHead: sha('b'),
    };
    const row = {
      project: p.id,
      name: p.name,
      base: 'main',
      key,
      terms,
      paused: true,
      pauseReason: 'Stopped by the owner',
      grant: grantAt(now),
      entries: [entry(id, approved)],
    };
    await t.services.kv.set(ns, key, row);
    const lane = await readLane(ctx, p);
    assert.deepEqual(lane, row);
  });
}

/** Store the queue an install of 0.3.0-rc.5 had in use: paused, set to
 * manual, with a grant.
 * @param {TestServices} t - Scratch services
 * @param {Project} p - Project
 * @param {unknown[]} entries - Its work
 * @returns {Promise<string>} Its key */
async function inUse(t, p, entries) {
  const key = await keyOfRc5(contextOf(t), p);
  await t.services.kv.set(ns, key, {
    project: p.id,
    name: p.name,
    base: 'main',
    key,
    paused: true,
    pauseReason: 'Stopped by the owner',
    automatic: false,
    grant: grantAt(t.clock.now()),
    entries,
  });
  return key;
}

it('keeps the pause and the manual choice of the empty queue an older release had in use', async () => {
  await using t = await createTestServices();
  const ctx = contextOf(t);
  const p = await projectWith(t, standing);
  const former = await inUse(t, p, []);
  await adoptQueues(ctx, p, 'main');
  const lane = await readLane(ctx, p);
  assert.equal(lane.paused, true);
  assert.equal(lane.pauseReason, 'Stopped by the owner');
  assert.equal(lane.automatic, false);
  // Repaired work lands under a grant as shipped, which the older release did not count.
  assert.equal(lane.grant, undefined);
  const left = await t.services.kv.get(ns, former);
  assert.equal(left, undefined);
});

it('prefers the queue an older release had in use to one it left behind', async () => {
  await using t = await createTestServices();
  const ctx = contextOf(t);
  const p = await projectWith(t, standing);
  const now = t.clock.now();
  const waiting = await work(t, p);
  const removed = await work(t, p);
  const old = { reviewedAt: now - 10 * hour };
  await inUse(t, p, [
    entry(waiting, { ...old, state: 'waiting' }),
    entry(removed, { ...old, state: 'removed' }),
  ]);
  const behind = digest(`left behind ${p.id}`);
  await t.services.kv.set(ns, behind, {
    project: p.id,
    name: p.name,
    base: 'main',
    key: behind,
    paused: false,
    automatic: true,
    entries: [entry(removed, { state: 'waiting', reviewedAt: now - hour })],
  });
  await adoptQueues(ctx, p, 'main');
  const lane = await readLane(ctx, p);
  assert.equal(lane.paused, true);
  assert.equal(lane.automatic, false);
  assert.equal(lane.grant, undefined);
  const states = Object.fromEntries(lane.entries.map(e => [e.id, e.state]));
  assert.deepEqual(states, { [waiting]: 'waiting', [removed]: 'removed' });
});

it('keeps the grant of an older release while nothing more counts than it counted', async () => {
  await using t = await createTestServices();
  const ctx = contextOf(t);
  const p = await projectWith(t, { ...standing, autoLandAfterRepair: false });
  await inUse(t, p, []);
  await adoptQueues(ctx, p, 'main');
  const lane = await readLane(ctx, p);
  assert.deepEqual(lane.grant, grantAt(t.clock.now()));
  assert.equal(lane.paused, true);
});

it('does not bring back a grant that the update ended when a setting is put back', async () => {
  await using t = await createTestServices();
  const ctx = contextOf(t);
  const p = await projectWith(t, standing);
  const former = await inUse(t, p, []);
  await adoptQueues(ctx, p, 'main');
  const left = await t.services.kv.get(ns, former);
  assert.equal(left, undefined);
  const neutral = await t.services.projects.update(p.id, {
    providerOverrides: {
      mergeQueue: { enabled: true, ...standing, autoLandAfterRepair: false },
    },
  });
  await adoptQueues(ctx, neutral, 'main');
  const lane = await readLane(ctx, neutral);
  assert.equal(lane.grant, undefined);
  assert.equal(lane.paused, true);
});

/** @type {[string,boolean[],true|undefined][]} */
const pauses = [
  ['of the queue itself', [true], true],
  ['of the queue itself and of somebody', [true, false], undefined],
  ['of somebody and of the queue itself', [false, true], undefined],
];
for (const [whose, marks, expected] of pauses) {
  it(`keeps a pause ${whose}`, async () => {
    await using t = await createTestServices();
    const ctx = contextOf(t);
    const p = await projectWith(t, standing);
    const { key, formerKey } = await laneFor(ctx, p, 'main');
    // The queue in use now, and the one in use before the update.
    const keys = [key, formerKey];
    for (const [i, own] of marks.entries()) {
      const at = keys.at(i - marks.length) ?? key;
      await t.services.kv.set(ns, at, {
        project: p.id,
        name: p.name,
        base: 'main',
        key: at,
        entries: [],
        paused: true,
        ...(own && { stoppedItself: true }),
      });
    }
    await adoptQueues(ctx, p, 'main');
    const lane = await readLane(ctx, p);
    assert.deepEqual([lane.paused, lane.stoppedItself], [true, expected]);
  });
}

it('keeps a qualified implicit lane from earlier terms for the same repository', async () => {
  await using t = await createTestServices();
  const ctx = contextOf(t);
  const initial = await projectWith(t, { checks: [['old-check']] });
  const p = await t.services.projects.update(initial.id, {
    defaultBranch: 'refs/heads/next',
  });
  const values = await pinned(ctx, p);
  values.values[3] = p.defaultBranch ?? '';
  const key = digest(JSON.stringify(values.values));
  const id = await work(t, p);
  await t.services.kv.set(ns, key, {
    key,
    project: p.id,
    name: p.name,
    base: 'refs/heads/next',
    paused: false,
    entries: [entry(id, { state: 'waiting', reviewedAt: t.clock.now() })],
  });
  const updated = await t.services.projects.update(p.id, {
    providerOverrides: {
      mergeQueue: { enabled: true, checks: [['new-check']] },
    },
  });
  await t.store.run('UPDATE jobs SET metadata=? WHERE id=?', [
    JSON.stringify({ mergeSource: digest('https://other.example/repo.git') }),
    id,
  ]);
  const unrelated = await policyFor(ctx, updated);
  assert.deepEqual(unrelated.bases, ['next']);
  await t.store.run('UPDATE jobs SET metadata=? WHERE id=?', [
    JSON.stringify({ mergeSource: digest(p.source) }),
    id,
  ]);

  const next = await policyFor(ctx, updated);
  assert.deepEqual(next.bases, ['refs/heads/next']);
  await adoptQueues(ctx, updated, next.bases[0]);
  const lane = await readLane(ctx, updated);
  assert.equal(lane.base, 'refs/heads/next');
  assert.equal(lane.entries[0]?.id, id);
});

it('keeps what an owner left out of the grants of queues it brings back or revokes', async () => {
  await using t = await createTestServices();
  const ctx = contextOf(t);
  const p = await projectWith(t, standing);
  const id = await work(t, p);
  const key = await inUse(t, p, [entry(id, { state: 'waiting' })]);
  const left = await t.services.kv.get(ns, key);
  left.grant.excludedCommits = ['left-out'];
  await t.services.kv.set(ns, key, left);

  const old = await readLane(ctx, p);
  await saveControl(ctx, p, { old, lane: old, action: 'revoke' });
  const revoked = await t.services.kv.get(ns, key);
  assert.equal(revoked.grant, undefined);
  assert.deepEqual(revoked.declined, ['left-out']);

  await t.services.kv.set(ns, key, left);
  await adoptQueues(ctx, p, 'main');
  const { declined } = await readLane(ctx, p);
  assert.deepEqual(declined, ['left-out']);
});
