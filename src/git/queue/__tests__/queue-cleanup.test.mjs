/** @import { Project } from '#services/models.d.ts' */

import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

import { control, inspectFailed } from '../control.mjs';
import { finishedWork, forgetFinished } from '../finished-work.mjs';
import { lanes } from '../merge.mjs';
import { processProject } from '../processor.mjs';
import { tidy } from '../retention.mjs';
import { readLane, saveLane } from '../state.mjs';
import { repository } from './merge-repo.mjs';
import { completeQueuedJob, createQueueProject } from './queue-fixture.mjs';

/** @import { TestServices } from '#test/types.d.ts' */
/** @import { QueueJobLinks } from './types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Entry } from '../types.d.ts' */
/** @typedef {Record<string,string|null>} Files */

const HOUR = 3600000;
const lines = (/** @type {string[]} */ ...rows) => `${rows.join('\n')}\n`;
const ten = Array.from({ length: 10 }, (_, i) => `line ${i}`);
/**
 * @param {Record<number,string|null>} edits - Replaced or deleted lines
 * @returns {string}
 */
const edited = edits =>
  lines(
    ...ten.flatMap((line, i) => {
      const next = i in edits ? edits[i] : line;

      return next === null ? [] : [next];
    })
  );

/** @param {TestServices} t - Scratch home and clock
 * @param {object} [policy] - Queue settings
 * @returns {Promise<{ ctx: ModuleContext; p: Project; run: (...args: string[]) => Promise<string>; base: string; commit: (parent: string, files: Files, message: string) => Promise<string>; move: (tip: string) => Promise<string>; add: (branch: string, change: Files | string, { parentId, depends }?: QueueJobLinks) => Promise<string>; fail: (id: string) => Promise<void>; patch: (change: (entries: Entry[]) => void) => Promise<void>; step: () => Promise<Map<string, Entry>>; notices: () => Record<string, unknown>[]; }>}
 */
async function lab(t, policy = {}) {
  const { source, run, base: root } = await repository(t.paths.home);
  const ctx = /** @type {ModuleContext} */ (
    /** @type {unknown} */ ({
      ...t,
      isLeader: () => true,
      verifyLeader: async () => true,
      log: { ...console, warn() {} },
    })
  );
  const { projects, queue } = t.services;
  const p = await createQueueProject(t.services, source, {
    review: { enabled: false },
    mergeQueue: { enabled: true, requireSignature: false, ...policy },
  });
  /** @param {string} parent - Commit to build on
   * @param {Files} files - New contents, or null to delete
   * @param {string} message - Subject
   * @returns {Promise<string>}
   */
  async function commit(parent, files, message) {
    await run('read-tree', parent);
    for (const [name, text] of Object.entries(files)) {
      if (text === null) {
        // Git needs a work tree for this, even without touching one.
        await run('--work-tree=.', 'update-index', '--force-remove', name);
        continue;
      }
      const path = join(t.paths.home, 'content');
      await writeFile(path, text);
      const blob = await run('hash-object', '-w', path);
      await run('update-index', '--add', '--cacheinfo', '100644', blob, name);
    }
    const tree = await run('write-tree');

    return run('commit-tree', tree, '-p', parent, '-m', message);
  }
  const base = await commit(
    root,
    {
      a: edited({}),
      b: edited({}),
      old: 'old\n',
      x: lines('function f() {', '}'),
    },
    'start'
  );
  /**
   * @param {string} tip - New target
   * @returns {Promise<string>}
   */
  const move = tip => run('branch', '-f', 'main', tip);
  await move(base);
  const actor = { by: 'test' };
  const finish = completeQueuedJob(queue, source);
  /** @param {string} branch - Published branch
   * @param {Files|string} change - Files to change on the first commit, or a reviewed commit
   * @param {QueueJobLinks} [links] - Earlier work
   * @returns {Promise<string>}
   */
  async function add(branch, change, { parentId, depends } = {}) {
    let head = change;
    if (typeof head !== 'string') {
      head = await commit(base, head, branch);
    }
    await run('branch', '-f', branch, head);
    const input = { project: p.id, title: branch, prompt: 'edit' };
    const work = await queue.enqueue({ ...input, parentId }, actor);
    await finish('Done', {
      commit: head,
      baseCommit: base,
      pushed: true,
      mergeBranch: branch,
    });
    await queue.enqueue(
      { ...input, kind: 'review', parentId: work.id, mode: 'ro' },
      actor
    );
    await finish('APPROVED', { baseCommit: head });
    await control(ctx, { action: 'add', id: work.id, depends }, 'owner', true);
    return work.id;
  }
  /** @param {(entries:Entry[])=>void} change - Direct edit of the record */
  const patch = async change => {
    const old = await readLane(ctx, p);
    const lane = structuredClone(old);
    change(lane.entries);
    await saveLane(ctx, old, lane);
  };
  /**
   * @param {string} id - Work that failed
   * @returns {Promise<void>}
   */
  const fail = id =>
    patch(entries => {
      const e = entries.find(row => row.id === id);
      assert.ok(e);
      e.state = 'failed';
      e.reason = 'New failures in checks 1';
    });
  /**
   * One pass of the leader.
   * @returns {Promise<Map<string, Entry>>}
   */
  const step = async () => {
    const current = await projects.get(p.id);
    await processProject(ctx, current);
    const lane = await readLane(ctx, p);

    return new Map(lane.entries.map(e => [e.id, e]));
  };
  /**
   * Notifications a person would see.
   * @returns {Record<string, unknown>[]}
   */
  const notices = () =>
    t
      .eventsOf('alert')
      .map(e => e.data)
      .filter(d => !d.resolved && d.kind !== 'merge.failure');

  return { ctx, p, run, base, commit, move, add, fail, patch, step, notices };
}

const change = { a: edited({ 2: 'new 2' }), b: edited({ 5: null }), c: 'c\n' };

it('retires waiting and failed work that a batch landing already contains', async () => {
  await using t = await createTestServices();
  const { base, commit, move, add, fail, step, notices } = await lab(t);
  const waiting = await add('one', change);
  const failed = await add('two', { d: 'd\n' });
  await fail(failed);
  // One commit carries both, and later work edits another file.
  const batch = await commit(base, { ...change, d: 'd\n' }, 'batch');
  const later = await commit(batch, { other: 'later\n' }, 'later');
  await move(later);
  const seen = await step();
  for (const id of [waiting, failed]) {
    const e = seen.get(id);
    assert.equal(e?.state, 'landed-equivalent', id);
    assert.equal(e?.reason, 'Already on main');
    assert.equal(e?.observedBase, later);
    assert.equal(e?.leftAt, t.clock.now());
    assert.equal(e?.finishedAt, t.clock.now());
  }
  const audit = await t.services.audit.list({
    action: 'merge.landed-equivalent',
  });
  assert.equal(audit.length, 2);
  assert.deepEqual(notices(), []);
  t.clock.advance(61000);
  await step();
  t.clock.advance(61000);
  await step();
  const [digested, ...more] = notices();
  assert.equal(more.length, 0);
  assert.equal(
    digested.text,
    'Merge queue retired 2 entries for demo → main: 2 already on main'
  );
});

it('keeps work the target holds only in part and says how much', async () => {
  await using t = await createTestServices();
  const { ctx, base, commit, move, add, fail, step } = await lab(t);
  const id = await add('one', change);
  await fail(id);
  const { c, ...most } = change;
  assert.ok(c);
  const tip = await commit(base, most, 'part');
  await move(tip);
  const seen = await step();
  assert.equal(seen.get(id)?.state, 'failed');
  assert.deepEqual(seen.get(id)?.overlap, { files: 3, contained: 2 });
  const [lane] = await lanes(ctx);
  assert.match(lane.entries[0].status, /Mostly on main: 2 of 3 files$/);
  await control(ctx, { action: 'remove', id }, 'owner', true);
});

it('never takes a revert or a coincidence for landed work', async () => {
  for (const [name, reviewed, target] of /** @type {const} */ ([
    [
      'different function',
      { x: lines('function f() {', '  start();', '}') },
      { x: lines('function f() {', '}', 'function g() {', '  start();', '}') },
    ],
    [
      'disabled new file',
      { new: 'start();\n' },
      { new: lines('/*', 'start();', '*/') },
    ],
    [
      'ambiguous adjacency',
      { a: edited({ 2: 'new 2' }) },
      { a: edited({ 2: 'new 2', 3: 'other' }) },
    ],
    ['revert', { a: edited({ 2: 'new 2' }) }, { a: edited({}) }],
    [
      'half reverted',
      { a: edited({ 2: 'new 2', 7: 'new 7' }) },
      { a: edited({ 2: 'new 2' }) },
    ],
    ['deletion undone', { a: edited({ 5: null }) }, { a: edited({ 6: 'x' }) }],
    ['deleted file back', { old: null }, { old: 'other\n' }],
    [
      'same line in another place',
      { a: edited({ 2: 'new 2' }) },
      { a: lines('w', 'x', 'new 2', 'y', 'z') },
    ],
    [
      'both lines present',
      { a: edited({ 2: 'new 2' }) },
      { a: edited({ 2: 'new 2', 3: 'line 2' }) },
    ],
    [
      'whitespace',
      { a: edited({ 2: 'new  2' }) },
      { a: edited({ 2: 'new 2' }) },
    ],
    ['binary', { bin: 'a\0b' }, { bin: 'a\0c' }],
  ])) {
    await using t = await createTestServices();
    const { base, commit, move, add, fail, step } = await lab(t);
    const head = await commit(base, reviewed, 'work');
    const id = await add('one', head);
    await fail(id);
    const landed = await commit(base, reviewed, 'landed');
    const tip = await commit(landed, target, 'after');
    await move(tip);
    const seen = await step();
    assert.equal(seen.get(id)?.state, 'failed', name);
    assert.equal(seen.get(id)?.overlap, undefined, name);
  }
});

it('compares a long queue in batches that take turns on a busy target', async () => {
  await using t = await createTestServices();
  const { base, commit, move, add, fail, step } = await lab(t);
  /** @type {Files} */
  const all = {};
  for (let i = 0; i < 14; i++) {
    const files = { [`f${i}`]: `${i}\n` };
    Object.assign(all, files);
    const id = await add(`w${i}`, files);
    await fail(id);
  }
  let tip = await commit(base, { other: 'x\n' }, 'unrelated');
  await move(tip);
  t.clock.advance(15000);
  const first = await step();
  const compared = [...first.values()].filter(e => e.inspected === tip);
  assert.equal(compared.length, 10);
  tip = await commit(tip, all, 'batch');
  await move(tip);
  t.clock.advance(15000);
  const second = await step();
  const states = [...second.values()].map(e => e.state);
  assert.equal(states.filter(s => s === 'landed-equivalent').length, 10);
  // The four that waited last time went first.
  assert.ok(states.slice(-4).every(s => s === 'landed-equivalent'));
  const third = await step();
  assert.ok([...third.values()].every(e => e.state === 'landed-equivalent'));
});

it('retires failures by age unless someone still decides or repairs', async () => {
  await using t = await createTestServices();
  const { add, fail, patch, step, notices } = await lab(t);
  /** @type {Record<string,string>} */
  const ids = {};
  for (const name of ['old', 'decision', 'repair', 'fix', 'approved']) {
    ids[name] = await add(name, { [name]: 'x\n' });
    await fail(ids[name]);
  }
  const { approvals, queue } = t.services;
  const approval = await approvals.create(
    { kind: 'action', summary: 'Decide', requestedBy: 'merge-queue' },
    { system: true }
  );
  const repair = await queue.enqueue(
    { project: 'demo', title: 'repair', prompt: 'x' },
    { by: 'test' }
  );
  await patch(entries => {
    const at = new Map(entries.map(e => [e.id, e]));
    Object.assign(at.get(ids.decision) ?? {}, { decisionRef: approval.ref });
    Object.assign(at.get(ids.approved) ?? {}, { approved: 'person:o' });
    Object.assign(at.get(ids.fix) ?? {}, { fix: repair.id });
    Object.assign(at.get(ids.repair) ?? {}, {
      repair: { active: repair.id, report: {}, attempts: [] },
    });
  });
  t.clock.advance(71 * HOUR);
  const before = await step();
  assert.equal(before.get(ids.old)?.state, 'failed');
  t.clock.advance(2 * HOUR);
  await approvals.get(approval.ref);
  const after = await step();
  assert.equal(after.get(ids.old)?.state, 'retired');
  assert.equal(after.get(ids.old)?.reason, 'Failed for more than 72 hours');
  for (const name of ['repair', 'fix', 'approved']) {
    assert.equal(after.get(ids[name])?.state, 'failed', name);
  }
  const { state } = await approvals.get(approval.ref);
  assert.equal(
    after.get(ids.decision)?.state,
    state === 'pending' ? 'failed' : 'retired'
  );
  await patch(() => {});
  t.clock.advance(61000);
  await step();
  assert.equal(notices().length, 1);
  assert.match(String(notices()[0].text), /failed for more than 72 hours/);
});

it('keeps failures for ever when the limit is 0', async () => {
  await using t = await createTestServices();
  const { add, fail, step } = await lab(t, {
    failedRetentionHours: 0,
  });
  const id = await add('one', change);
  await fail(id);
  t.clock.advance(20 * 24 * HOUR);
  const seen = await step();
  assert.equal(seen.get(id)?.state, 'failed');
});

it('replaces a failure at once and counts it in the digest', async () => {
  await using t = await createTestServices();
  const { base, commit, add, fail, step, notices } = await lab(t);
  const first = await commit(base, change, 'one');
  const old = await add('one', first);
  await fail(old);
  const next = await commit(first, { e: 'e\n' }, 'two');
  const id = await add('two', next, { parentId: old });
  const seen = await step();
  assert.equal(seen.get(old)?.state, 'superseded');
  assert.equal(seen.get(old)?.supersededBy, id);
  t.clock.advance(61000);
  await step();
  assert.match(String(notices().at(-1)?.text), /1 replaced by newer work/);
});

it('drops old history, keeps its audit and remembers landed branches', async () => {
  await using t = await createTestServices();
  const { ctx, p, base, commit, move, add, step, patch } = await lab(t, {
    staleDays: 3650,
  });
  const head = await commit(base, change, 'one');
  const landed = await add('one', head);
  const removed = await add('two', { d: 'd\n' });
  await t.services.kv.set(
    'git-created',
    JSON.stringify([p.id, p.source, 'one']),
    { commit: head }
  );
  const needs = await add(
    'three',
    { e: 'e\n' },
    {
      depends: [landed],
    }
  );
  const tip = await commit(base, change, 'squash');
  await move(tip);
  await step();
  await control(ctx, { action: 'remove', id: removed }, 'owner', true);
  t.clock.advance(31 * 24 * HOUR);
  // An owner's removal holds as long as the review could be queued again.
  const kept = await step();
  assert.deepEqual(
    [...kept.keys()].toSorted(),
    [landed, removed, needs].toSorted()
  );
  await t.services.projects.update(p.id, {
    providerOverrides: {
      review: { enabled: false },
      mergeQueue: { enabled: true, requireSignature: false, staleDays: 60 },
    },
  });
  t.clock.advance(28 * 24 * HOUR);
  await patch(entries => {
    const waiting = entries.find(e => e.id === needs);
    assert.ok(waiting);
    waiting.reviewedAt = t.clock.now();
  });
  t.clock.advance(2 * 24 * HOUR);
  const dependent = await step();
  assert.deepEqual([...dependent.keys()], [landed, needs]);
  await control(ctx, { action: 'remove', id: needs }, 'owner', true);
  const last = await step();
  assert.deepEqual([...last.keys()], [needs]);
  const [work, ...more] = await finishedWork(t.services, p);
  assert.deepEqual(more, []);
  assert.equal(work.base, 'main');
  const { id, candidate, reviewedBase } = work.entry;
  assert.deepEqual(
    { id, head: work.entry.head, candidate, reviewedBase },
    { id: landed, head, candidate: tip, reviewedBase: base }
  );
  await forgetFinished(t.services, p, new Set(['one', 'main']));
  const held = await finishedWork(t.services, p);
  assert.equal(held.length, 1);
  await forgetFinished(t.services, p, new Set(['main']));
  const gone = await finishedWork(t.services, p);
  assert.deepEqual(gone, []);
  for (const action of ['merge.landed-equivalent', 'merge.remove']) {
    const audit = await t.services.audit.list({ action });
    assert.ok(audit.length > 0, action);
  }
});

it('changes every failed entry in one request, for owners only', async () => {
  await using t = await createTestServices();
  const { ctx, p, add, fail, patch } = await lab(t);
  const ids = [];
  for (const name of ['one', 'two', 'three']) {
    const id = await add(name, { [name]: 'x\n' });
    ids.push(id);
  }
  const [first, second, waiting] = ids;
  /** @param {'retry-failed'|'remove-failed'} action - Bulk command
   * @param {boolean} [owner] - Privileged caller
   * @returns {ReturnType<typeof control>}
   */
  const all = (action, owner = true) =>
    control(ctx, { action, id: p.id }, 'owner', owner);
  await assert.rejects(all('remove-failed'), /No failed entries/);
  await fail(first);
  await fail(second);
  await assert.rejects(all('remove-failed', false), /Owner approval/);
  const updates = t.eventsOf('merge.updated').length;
  await all('retry-failed');
  assert.equal(t.eventsOf('merge.updated').length, updates + 1);
  let lane = await readLane(ctx, p);
  assert.ok(lane.entries.every(e => e.state === 'waiting'));
  await fail(first);
  await patch(entries => {
    const e = entries.find(row => row.id === second);
    assert.ok(e);
    Object.assign(e, { state: 'failed', reason: 'VespiaryError: odd' });
  });
  const [shown] = await lanes(ctx);
  const text = shown.entries.map(e => e.status).join();
  assert.match(text, /Blocked · odd/);
  assert.doesNotMatch(text, /VespiaryError/);
  await all('remove-failed');
  lane = await readLane(ctx, p);
  const states = new Map(lane.entries.map(e => [e.id, e.state]));
  assert.equal(states.get(first), 'removed');
  assert.equal(states.get(second), 'removed');
  assert.equal(states.get(waiting), 'waiting');
  const audit = await t.services.audit.list({ action: 'merge.remove' });
  assert.deepEqual(
    audit.map(row => row.target).toSorted(),
    [first, second].toSorted()
  );
});

for (const action of /** @type {const} */ (['retry-failed', 'remove-failed'])) {
  it(`verifies eligible entries and records bounded audit data for ${action}`, async () => {
    await using t = await createTestServices();
    const { ctx, p, add, fail } = await lab(t);
    const first = await add('first', { first: 'x\n' });
    const second = await add('second', { second: 'x\n' });
    const later = await add('later', { later: 'x\n' });
    await fail(first);
    await fail(second);
    const review = await t.services.jobs.latestReview(second);
    assert.ok(review);
    await t.services.jobs.removeOne(review.id, { by: 'owner' });

    const command = { action, id: p.id };
    const before = await readLane(ctx, p);
    await assert.rejects(inspectFailed(ctx, command, false), /Owner approval/);
    const shown = await inspectFailed(ctx, command, true);
    const ids = shown.entries.map(entry => entry.id);
    assert.deepEqual(
      shown.entries.map(entry => entry.title).toSorted(),
      action === 'retry-failed' ? ['first'] : ['first', 'second']
    );
    const afterPreview = await readLane(ctx, p);
    assert.deepEqual(afterPreview, before);

    await fail(later);
    const changed = await readLane(ctx, p);
    await assert.rejects(
      control(ctx, { ...command, failedIds: ids }, 'owner', true),
      /Eligible failed entries changed/
    );
    const afterConflict = await readLane(ctx, p);
    assert.deepEqual(afterConflict, changed);

    const refreshed = await inspectFailed(ctx, command, true);
    const failedIds = refreshed.entries.map(entry => entry.id);
    await control(ctx, { ...command, failedIds }, 'owner', true);
    const after = await readLane(ctx, p);
    assert.deepEqual(
      Object.fromEntries(after.entries.map(e => [e.id, e.state])),
      action === 'retry-failed'
        ? { [first]: 'waiting', [second]: 'failed', [later]: 'waiting' }
        : { [first]: 'removed', [second]: 'removed', [later]: 'removed' }
    );
    const audit = await t.services.audit.list({
      action: action === 'retry-failed' ? 'merge.retry' : 'merge.remove',
    });
    assert.deepEqual(
      audit.map(row => row.target).toSorted(),
      failedIds.toSorted()
    );
    for (const row of audit) {
      assert.deepEqual(row.data, { action, id: row.target, base: after.base });
    }
  });
}

it('keeps the approved work behind a live repair on record', async () => {
  await using t = await createTestServices();
  const { ctx, p, add, step } = await lab(t);
  const id = await add('one', change);
  const lane = await readLane(ctx, p);
  const [live] = lane.entries;
  const old = { ...live, state: 'superseded', leftAt: 1, reviewedAt: 1 };
  lane.entries = [
    { ...old, id: 'j_original', supersededBy: 'j_other' },
    { ...old, id: 'j_unrelated' },
    { ...live, gate: { of: 'j_original', chain: ['j_original'], attempts: 1 } },
  ];
  await tidy(ctx, p, lane, { historyDays: 1, staleDays: 1 });
  assert.deepEqual(
    lane.entries.map(e => e.id),
    ['j_original', id]
  );
  await step();
});

it('keeps failed prerequisites retryable until live dependents can proceed', async () => {
  for (const action of ['retry', 'squash']) {
    await using t = await createTestServices();
    const { ctx, base, commit, move, add, fail, step } = await lab(t, {
      failedRetentionHours: 1,
    });
    const first = await add('one', change);
    const next = await add('two', { other: 'more\n' }, { depends: [first] });
    await fail(first);
    t.clock.advance(HOUR + 1);
    const waiting = await step();
    assert.equal(waiting.get(first)?.state, 'failed');
    assert.equal(waiting.get(next)?.state, 'waiting');
    if (action === 'retry') {
      await control(ctx, { action: 'retry', id: first }, 'owner', true);
    }
    const tip = await commit(base, change, 'squash');
    await move(tip);
    const seen = await step();
    assert.equal(seen.get(first)?.state, 'landed-equivalent');
    assert.notEqual(seen.get(next)?.state, 'waiting');
  }
});

it('never lets an expired approval wait for its comparison', async () => {
  await using t = await createTestServices();
  const { base, commit, move, add, step } = await lab(t);
  for (let i = 0; i < 12; i++) {
    await add(`w${i}`, { [`f${i}`]: `${i}\n` });
  }
  const tip = await commit(base, { other: 'x\n' }, 'unrelated');
  await move(tip);
  t.clock.advance(31 * 24 * HOUR);
  const seen = await step();
  const states = [...seen.values()].map(e => e.state);
  assert.deepEqual(new Set(states), new Set(['retired']));
});

it('leaves a failed entry out of Failed while its repair is queued or running', async () => {
  await using t = await createTestServices();
  const { ctx, p, add, fail, patch } = await lab(t);
  const id = await add('one', { one: 'x\n' });
  await fail(id);
  const repair = await t.services.queue.enqueue(
    { project: p.id, title: 'Fix one', prompt: 'Fix it.' },
    { by: 'person:owner' }
  );
  await patch(entries => {
    Object.assign(entries[0], { fix: repair.id, needsPerson: true });
  });
  const shown = async () => {
    const [lane] = await lanes(ctx);
    return lane.entries[0];
  };
  for (const state of ['queued', 'running']) {
    await t.store.run('UPDATE jobs SET state=? WHERE id=?', [state, repair.id]);
    const row = await shown();
    assert.equal(row.state, 'repairing', state);
    assert.equal(row.category, 'Landing', state);
    assert.equal(row.needsPerson, undefined, state);
    for (const action of /** @type {const} */ ([
      'retry-failed',
      'remove-failed',
    ])) {
      await assert.rejects(
        control(ctx, { action, id: p.id }, 'owner', true),
        /No failed entries/
      );
    }
  }
  await t.store.run("UPDATE jobs SET state='failed' WHERE id=?", [repair.id]);
  const again = await shown();
  assert.equal(again.state, 'failed');
  assert.equal(again.category, 'Failed');
  assert.equal(again.needsPerson, true);
  await control(ctx, { action: 'remove-failed', id: p.id }, 'owner', true);
  const lane = await readLane(ctx, p);
  assert.equal(lane.entries[0].state, 'removed');
});
