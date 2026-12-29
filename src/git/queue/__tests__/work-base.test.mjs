import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

import { control } from '../control.mjs';
import { discover } from '../enrollment.mjs';
import { lanes } from '../merge.mjs';
import { needsReviewDecision } from '../standing-grant.mjs';
import { readLane } from '../state.mjs';
import { enrollment } from './merge-helpers.mjs';

for (const fix of [false, true]) {
  it(`finishes review quietly outside the served branches (fix ${fix})`, async () => {
    await using t = await createTestServices();
    const { ctx, p, work, head, finish } = await enrollment(t);
    const { reviews, jobs, kv } = t.services;
    await t.store.run("UPDATE jobs SET base_ref='integration' WHERE id=?", [
      work.id,
    ]);
    await reviews.tick();
    let commit = head;
    if (fix) {
      await finish(`BLOCKER: Broken save\nVERDICT: CHANGES REQUESTED ${head}`, {
        baseCommit: head,
      });
      await reviews.tick();
      commit = 'b'.repeat(40);
      await finish('B1 fixed: opens job safely', {
        commit,
        pushed: true,
        mergeBranch: `vespiary/${work.id}`,
      });
      await reviews.tick();
    }
    const review = await finish(`VERDICT: APPROVED ${commit}`, {
      baseCommit: commit,
    });
    await reviews.tick();
    await discover(ctx);
    const lane = await readLane(ctx, p);
    assert.deepEqual(lane.entries, []);
    for (const id of [work.id, review.id]) {
      const job = await jobs.get(id);
      assert.equal(job.autopilot?.status, 'approved');
      assert.match(job.autopilot?.reason ?? '', /integration.*does not serve/);
    }
    const refused = await kv.keys('merge.refused');
    assert.deepEqual(refused, []);
    assert.deepEqual(
      t.eventsOf('alert').filter(e => e.data.status === 'approved'),
      []
    );
  });
}

for (const ref of [
  'origin/next',
  'refs/remotes/origin/next',
  null,
  'stack',
  'commit',
  'unknown',
]) {
  it(`routes automatic pickup by work base (${ref})`, async () => {
    await using t = await createTestServices();
    const { ctx, p, work, head, finish, input, actor } = await enrollment(
      t,
      false
    );
    const { queue, projects } = t.services;
    await projects.update(p.id, {
      providerOverrides: {
        land: { enabled: true, baseBranches: ['main', 'next'] },
        review: { enabled: false },
      },
    });
    await t.store.run("UPDATE jobs SET base_ref='next' WHERE id=?", [work.id]);
    const checkouts = new Map([
      ['stack', `refs/heads/vespiary/${work.id}`],
      ['commit', head],
      ['unknown', 'd'.repeat(40)],
    ]);
    const baseRef = checkouts.get(ref ?? '') ?? ref;
    const child = await queue.enqueue({ ...input, baseRef }, actor);
    const commit = 'c'.repeat(40);
    await finish('done', {
      commit,
      pushed: true,
      mergeBranch: `vespiary/${child.id}`,
    });
    await queue.enqueue(
      { ...input, parentId: child.id, kind: 'review' },
      actor
    );
    await finish('APPROVED', { baseCommit: commit });
    await discover(ctx);
    const queues = await lanes(ctx);
    assert.deepEqual(
      queues.flatMap(l => l.entries.map(() => l.base)),
      ref === 'unknown' || ref === 'origin/next' ? [] : [ref ? 'next' : 'main']
    );
  });
}

it('shows old mismatches and warns before an explicit cross-branch add', async () => {
  await using t = await createTestServices();
  const { ctx, p, work, head, manual, finish } = await enrollment(t, false);
  await manual();
  await finish('APPROVED', { baseCommit: head });
  await discover(ctx);
  // Simulate the row an earlier release put in main.
  await t.store.run("UPDATE jobs SET base_ref='integration' WHERE id=?", [
    work.id,
  ]);
  const [shown] = await lanes(ctx);
  assert.match(shown.entries[0].branchWarning ?? '', /integration.*main/);
  await control(ctx, { action: 'remove', id: work.id }, 'owner', true);
  const add = {
    action: /** @type {const} */ ('add'),
    id: work.id,
    base: 'main',
  };
  await assert.rejects(control(ctx, add, 'owner', true), /integration.*main/);
  await control(ctx, { ...add, confirmBase: true }, 'owner', true);
  const updated = await readLane(ctx, p);
  assert.equal(updated.entries[0].state, 'waiting');
});

it('starts a follow-up on the source branch and skips a pending approval from an older leader', async () => {
  await using t = await createTestServices();
  const { ctx, work, manual, finish, head, actor, input, p } = await enrollment(
    t,
    false
  );
  await t.store.run("UPDATE jobs SET base_ref='integration' WHERE id=?", [
    work.id,
  ]);
  await manual();
  const review = await finish('APPROVED', { baseCommit: head });
  const { kv, queue } = t.services;
  const initial = await kv.keys('merge.reviews');
  assert.deepEqual(initial, []);
  await kv.set('merge.reviews', `${review.finishedAt}-${review.id}`, {
    project: p.id,
    id: work.id,
  });
  await discover(ctx);
  const lane = await readLane(ctx, p);
  assert.deepEqual(lane.entries, []);
  const pending = await kv.keys('merge.reviews');
  assert.deepEqual(pending, []);
  const child = await queue.enqueue({ ...input, followUpOf: work.id }, actor);
  assert.equal(child.baseRef, 'integration');
});

it('stops at a cycle, missing job or cross-project job branch', async () => {
  await using t = await createTestServices();
  const { p, work, input, actor } = await enrollment(t, false);
  const { projects, queue, jobs } = t.services;
  const other = await projects.create({
    name: 'other',
    sourceKind: 'git',
    source: 'https://example.test/other.git',
    defaultBranch: 'main',
  });
  const foreign = await queue.enqueue({ ...input, project: other.id }, actor);
  for (const id of [work.id, foreign.id, `j_${'0'.repeat(22)}`]) {
    await t.store.run('UPDATE jobs SET base_ref=? WHERE id=?', [
      `vespiary/${id}`,
      work.id,
    ]);
    const bases = await jobs.workBases(p, [work.id]);
    assert.equal(bases.size, 0);
  }
});

it('resolves a legacy stack on a named work branch through a commit', async () => {
  await using t = await createTestServices();
  const { p, work, input, actor, head, finish } = await enrollment(t, false);
  const { jobs, queue } = t.services;
  await t.store.run("UPDATE jobs SET base_ref='integration' WHERE id=?", [
    work.id,
  ]);
  const stacked = await queue.enqueue({ ...input, baseRef: head }, actor);
  await finish('done', {
    commit: 'c'.repeat(40),
    pushed: true,
    mergeBranch: 'feature/stack',
  });
  const top = await queue.enqueue(
    { ...input, baseRef: 'refs/heads/feature/stack' },
    actor
  );
  const bases = await jobs.workBases(p, [stacked.id, top.id]);
  assert.equal(bases.get(stacked.id), 'integration');
  assert.equal(bases.get(top.id), 'integration');
  await finish('done', {
    baseCommit: 'c'.repeat(40),
    commit: 'd'.repeat(40),
    mergeBranch: `vespiary/${top.id}`,
    pushed: true,
  });
  const completed = await jobs.workBases(p, [top.id]);
  assert.equal(completed.get(top.id), 'integration');
});

for (const [kind, ref, expected] of /** @type {const} */ ([
  ['follow-up', 'main', undefined],
  ['fix', 'main', undefined],
  ['fix', 'next', 'next'],
  ['follow-up', 'next', 'next'],
  ['missing', null, undefined],
  ['literal', 'origin/main', 'origin/main'],
  ['fix', 'refs/tags/v1', undefined],
  ['fix', 'd'.repeat(40), undefined],
])) {
  it(`requires consistent branch evidence for enrollment and standing approval (${kind}, ${ref})`, async () => {
    await using t = await createTestServices();
    const { ctx, p, work, finish, input, actor } = await enrollment(t, false);
    const { queue, projects } = t.services;
    await projects.update(p.id, {
      providerOverrides: {
        land: { enabled: true, baseBranches: ['main', 'next', 'origin/main'] },
        review: { enabled: false },
      },
    });
    await t.store.run("UPDATE jobs SET base_ref='next' WHERE id=?", [work.id]);
    const relation =
      kind === 'follow-up'
        ? { followUpOf: work.id }
        : { baseRef: ref, parentId: kind === 'fix' ? work.id : undefined };
    const child = await queue.enqueue({ ...input, ...relation }, actor);
    await t.store.run('UPDATE jobs SET base_ref=? WHERE id=?', [ref, child.id]);
    const commit = 'c'.repeat(40);
    await finish('done', {
      commit,
      pushed: true,
      mergeBranch: `vespiary/${child.id}`,
    });
    await queue.enqueue(
      { ...input, parentId: child.id, kind: 'review' },
      { by: 'person:reviewer' }
    );
    const review = await finish('APPROVED', { baseCommit: commit });
    await discover(ctx);
    const queues = await lanes(ctx);
    assert.deepEqual(
      queues.flatMap(l => l.entries.map(() => l.base)),
      expected ? [expected] : []
    );
    const project = await projects.get(p.id);
    for (const { base } of queues) {
      const lane = await readLane(ctx, project, base);
      const entry = {
        id: child.id,
        head: commit,
        review: review.id,
        reviewedAt: t.clock.now(),
        priority: 0,
        depends: [],
        state: /** @type {const} */ ('needs decision'),
        candidate: commit,
      };
      const needs = await needsReviewDecision(ctx, lane, entry);
      assert.equal(needs, lane.base !== expected, lane.base);
    }
  });
}

const tip = 'b'.repeat(40);
for (const [
  kind,
  current,
  baseCommit,
  expected,
  defaultBranch = 'develop',
  baseRef,
] of /** @type {const} */ ([
  ['fresh', 'develop', 'd'.repeat(40), 'develop'],
  ['fresh', 'main', 'd'.repeat(40), 'develop'],
  ['fresh', 'main', undefined, 'develop'],
  ['fresh', 'main', tip, 'develop'],
  ['fresh', 'main', tip, 'develop', 'refs/heads/develop'],
  ['fresh', 'main', tip, 'develop', 'refs/remotes/origin/develop'],
  [
    'explicit',
    'main',
    tip,
    'develop',
    'refs/remotes/origin/develop',
    'refs/heads/develop',
  ],
  ['explicit', 'main', tip, 'develop', 'develop', 'refs/heads/develop'],
  ['stack', 'develop', tip, 'main', 'main', 'refs/heads/develop'],
  ['stack', 'develop', tip, 'main', 'origin/develop', 'refs/heads/develop'],
  ['legacy', 'main', tip, undefined],
  ['legacy', 'develop', tip, undefined],
  ['legacy', 'main', 'd'.repeat(40), undefined],
  ['legacy', 'main', undefined, undefined],
])) {
  it(`preserves enqueue-time branch intent (${kind}, ${defaultBranch} to ${current}, ${baseCommit ?? 'missing'})`, async () => {
    await using t = await createTestServices();
    const { ctx, p, finish, input, actor } = await enrollment(t, false);
    const { projects, queue, jobs } = t.services;
    await projects.update(p.id, {
      providerOverrides: {
        jobBranchPatterns: ['develop'],
        review: { enabled: false },
      },
    });
    const earlier = await queue.enqueue({ ...input, branch: 'develop' }, actor);
    assert.equal(earlier.baseRef, 'main');
    await finish('done', {
      commit: tip,
      mergeBranch: 'develop',
      pushed: true,
    });
    const initial = await projects.update(p.id, {
      defaultBranch,
      providerOverrides: {
        land: { enabled: true, baseBranches: ['main', 'develop'] },
        review: { enabled: false },
      },
    });
    const work = await queue.enqueue(
      baseRef ? { ...input, baseRef } : input,
      actor
    );
    assert.equal(work.baseRef, baseRef ?? defaultBranch);
    const commit = 'c'.repeat(40);
    await finish('done', {
      baseCommit,
      commit,
      pushed: true,
      mergeBranch: `vespiary/${work.id}`,
    });
    if (kind === 'legacy') {
      await t.store.run('UPDATE jobs SET enqueue_default=NULL WHERE id=?', [
        work.id,
      ]);
    }
    const before = await jobs.workBases(initial, [work.id]);
    assert.equal(before.get(work.id), expected);
    const project = await projects.update(p.id, { defaultBranch: current });
    await queue.enqueue(
      { ...input, parentId: work.id, kind: 'review' },
      { by: 'person:reviewer' }
    );
    const review = await finish('APPROVED', { baseCommit: commit });
    await discover(ctx);
    const bases = await jobs.workBases(project, [work.id]);
    const queues = await lanes(ctx);
    assert.equal(bases.get(work.id), expected);
    assert.deepEqual(
      queues.flatMap(l => l.entries.map(() => l.base)),
      expected ? [expected] : []
    );
    for (const base of ['main', 'develop']) {
      const lane = await readLane(ctx, project, base);
      const needs = await needsReviewDecision(ctx, lane, {
        id: work.id,
        head: commit,
        review: review.id,
        reviewedAt: t.clock.now(),
        priority: 0,
        depends: [],
        state: 'needs decision',
        candidate: commit,
      });
      assert.equal(needs, base !== expected, base);
    }
  });
}
