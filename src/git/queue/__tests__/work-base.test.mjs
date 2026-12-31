import assert from 'node:assert/strict';
import { rename, rm } from 'node:fs/promises';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createLogger } from '#core/logger.mjs';
import { gitEnv } from '#executor/git.mjs';
import { createWorkspaceManager } from '#executor/workspace.mjs';
import { jobChecksFor } from '#git/job-checks.mjs';
import { createSourceRepo, git } from '#test/executor.mjs';
import { createTestServices } from '#test/services.mjs';

import { adoptQueues } from '../adoption.mjs';
import { QUEUE_NAMESPACE } from '../constants.mjs';
import { control } from '../control.mjs';
import { discover } from '../enrollment.mjs';
import { lanes } from '../merge.mjs';
import { laneFor } from '../policy.mjs';
import { needsReviewDecision } from '../standing-grant.mjs';
import { readLane } from '../state.mjs';
import { enrollment } from './merge-helpers.mjs';

for (const fix of [false, true]) {
  it(`finishes review quietly outside the served branches (fix ${fix})`, async () => {
    await using t = await createTestServices();
    const { ctx, p, work, head, finish } = await enrollment(t);
    const { reviews, jobs, kv } = t.services;
    // Executors record the original base of finished work.
    const saved = await jobs.get(work.id);
    await t.store.run(
      "UPDATE jobs SET base_ref='integration', metadata=? WHERE id=?",
      [
        JSON.stringify({ ...saved.metadata, baseCommit: 'c'.repeat(40) }),
        work.id,
      ]
    );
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
      baseCommit: ref === 'stack' ? head : undefined,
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

it('matches a stacked checkout to the exact round that produced its tip', async () => {
  await using t = await createTestServices();
  const { ctx, p, work, finish, input, actor } = await enrollment(t, false);
  const { jobs, queue } = t.services;
  const { branch } = await jobs.get(work.id);
  assert.ok(branch);
  const fix = await queue.enqueue(
    { ...input, parentId: work.id },
    { by: 'review-autopilot' }
  );
  assert.equal(fix.branch, branch);
  const fixedTip = 'b'.repeat(40);
  await finish('Done', {
    commit: fixedTip,
    pushed: true,
    mergeBranch: branch,
  });
  const child = await queue.enqueue(
    { ...input, baseRef: `refs/remotes/origin/${branch}` },
    actor
  );
  const commit = 'c'.repeat(40);
  await finish('Done', {
    baseCommit: fixedTip,
    checkedOutBase: branch,
    commit,
    pushed: true,
    mergeBranch: `vespiary/${child.id}`,
  });
  await queue.enqueue({ ...input, parentId: child.id, kind: 'review' }, actor);
  await finish('APPROVED', { baseCommit: commit });
  await discover(ctx);
  const bases = await jobs.workBases(p, [child.id]);
  assert.equal(bases.get(child.id), 'main');
  const lane = await readLane(ctx, p);
  assert.deepEqual(
    lane.entries.map(entry => entry.id),
    [child.id]
  );
});

it('keeps an unverified checkout off a lane named like its requested ref', async () => {
  await using t = await createTestServices();
  const { ctx, p, input, actor, finish } = await enrollment(t, false);
  const { jobs, projects, queue } = t.services;
  const project = await projects.update(p.id, {
    providerOverrides: {
      land: { enabled: true, baseBranches: ['main', 'release'] },
    },
  });
  const child = await queue.enqueue({ ...input, baseRef: 'release' }, actor);
  const commit = 'c'.repeat(40);
  await finish('Done', {
    baseCommit: 'b'.repeat(40),
    checkedOutBase: '',
    commit,
    pushed: true,
    mergeBranch: `vespiary/${child.id}`,
  });
  await queue.enqueue({ ...input, parentId: child.id, kind: 'review' }, actor);
  await finish('APPROVED', { baseCommit: commit });
  await discover(ctx);
  const bases = await jobs.workBases(project, [child.id]);
  assert.equal(bases.has(child.id), false);
  const lane = await readLane(ctx, project, 'release');
  assert.deepEqual(lane.entries, []);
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
  ['literal', 'refs/heads/origin/main', 'origin/main'],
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

for (const [prefix, qualifier] of [
  ['vespiary/', ''],
  ['vespiary-', ''],
  ['feature/', ''],
  ['vespiary/', 'refs/heads/'],
  ['vespiary-', 'refs/remotes/origin/'],
  ['vespiary/', 'origin/'],
  ['vespiary-', 'origin/'],
  ['feature/', 'origin/'],
  ['vespiary/', 'legacy'],
  ['vespiary-', 'legacy'],
  ['feature/', 'legacy'],
  ['vespiary-', 'legacy malformed name'],
]) {
  it(`resolves promoted defaults from checkout evidence (${prefix}, ${qualifier || 'unqualified'})`, async () => {
    await using t = await createTestServices();
    const { ctx, p, work, head, finish, input, actor } = await enrollment(
      t,
      false
    );
    const { jobs, projects, queue } = t.services;
    const branch =
      qualifier === 'legacy malformed name'
        ? 'vespiary-j_incomplete'
        : `${prefix}${work.id}`;
    await t.store.run('UPDATE jobs SET branch=? WHERE id=?', [branch, work.id]);
    const legacy = qualifier.startsWith('legacy');
    const defaultBranch = legacy ? branch : `${qualifier}${branch}`;
    const project = await projects.update(p.id, {
      defaultBranch,
      providerOverrides: {
        land: {
          enabled: true,
          baseBranches: qualifier.startsWith('refs/') ? [] : ['main', branch],
        },
        review: { enabled: false },
      },
    });
    const fresh = await queue.enqueue(input, actor);
    assert.equal(fresh.baseRef, project.defaultBranch);
    const commit = 'c'.repeat(40);
    await finish('Done', {
      baseCommit: head,
      checkedOutBase: qualifier === 'origin/' ? branch : undefined,
      commit,
      pushed: true,
      mergeBranch: `vespiary/${fresh.id}`,
    });
    if (legacy) {
      await t.store.run('UPDATE jobs SET enqueue_default=NULL WHERE id=?', [
        fresh.id,
      ]);
    }
    await queue.enqueue(
      { ...input, parentId: fresh.id, kind: 'review' },
      { by: 'person:reviewer' }
    );
    const review = await finish('APPROVED', { baseCommit: commit });
    await discover(ctx);
    const bases = await jobs.workBases(project, [fresh.id]);
    assert.equal(bases.get(fresh.id), legacy ? undefined : branch);
    const queues = await lanes(ctx);
    assert.deepEqual(
      queues.flatMap(l => l.entries.map(() => l.base)),
      legacy ? [] : [branch]
    );
    for (const { base } of queues) {
      const lane = await readLane(ctx, project, base);
      const needs = await needsReviewDecision(ctx, lane, {
        id: fresh.id,
        head: commit,
        review: review.id,
        reviewedAt: t.clock.now(),
        priority: 0,
        depends: [],
        state: 'needs decision',
        candidate: commit,
      });
      assert.equal(needs, legacy || base !== branch, base);
    }
  });
}

for (const [
  name,
  literal,
  recordsBase,
  local = false,
] of /** @type {const} */ ([
  ['tracking fallback to next', false, true],
  ['literal origin/next', true, true],
  ['older worker without checkout evidence', false, false],
  ['local branch origin/next', false, true, true],
])) {
  it(`routes reviewed origin/next work by checkout (${name})`, async () => {
    await using t = await createTestServices();
    const {
      ctx,
      p,
      work: prior,
      finish,
      input,
      actor,
    } = await enrollment(t, false);
    const { jobs, projects, queue } = t.services;
    const source = await createSourceRepo();
    try {
      git(source, ['branch', 'next']);
      if (literal || local) {
        git(source, ['commit', '--allow-empty', '-qm', 'literal branch tip']);
      }
      if (literal) {
        git(source, ['branch', 'origin/next']);
      }
      await rename(source, fileURLToPath(p.source));
    } finally {
      await rm(source, { recursive: true, force: true });
    }
    const project = await projects.update(p.id, {
      providerOverrides: {
        land: { enabled: true, baseBranches: ['main', 'next', 'origin/next'] },
        review: { enabled: false },
      },
    });
    const branch = literal ? 'origin/next' : 'next';
    const work = await queue.enqueue(
      {
        ...input,
        baseRef: 'origin/next',
        metadata: { checkedOutBase: 'main' },
      },
      actor
    );
    const manager = createWorkspaceManager({
      paths: t.paths,
      log: createLogger({ level: 'silent' }),
      env: gitEnv({ PATH: process.env.PATH, HOME: t.paths.home }),
      isolated: false,
    });
    if (local) {
      const { repoDir } = await manager.prepare(
        { ...prior, branch: null, baseRef: 'main', mode: 'ro' },
        project
      );
      assert.ok(repoDir);
      git(repoDir, ['branch', 'origin/next', 'refs/remotes/origin/main']);
    }
    const workspace = await manager.prepare(work, project);
    const actualBase = git(workspace.root, ['rev-parse', 'HEAD']);
    assert.equal(
      actualBase,
      git(fileURLToPath(p.source), [
        'rev-parse',
        `refs/heads/${local ? 'main' : branch}`,
      ])
    );
    const expected = recordsBase && !local ? branch : undefined;
    if (recordsBase) {
      assert.equal(workspace.checkedOutBase, expected);
    }
    const commit = 'c'.repeat(40);
    await finish('Done', {
      baseCommit: actualBase,
      ...(recordsBase ? { checkedOutBase: workspace.checkedOutBase } : {}),
      commit,
      pushed: true,
      mergeBranch: `vespiary/${work.id}`,
    });
    if (!recordsBase) {
      const { metadata } = await jobs.get(work.id);
      await t.store.run('UPDATE jobs SET metadata=? WHERE id=?', [
        JSON.stringify({ ...metadata, checkedOutBase: 'main' }),
        work.id,
      ]);
    }
    await queue.enqueue(
      { ...input, parentId: work.id, kind: 'review' },
      { by: 'person:reviewer' }
    );
    await finish('APPROVED', { baseCommit: commit });
    await discover(ctx);
    const bases = await jobs.workBases(project, [work.id]);
    assert.equal(bases.get(work.id), expected);
    const queues = await lanes(ctx);
    assert.deepEqual(
      queues.flatMap(l => l.entries.map(() => l.base)),
      expected ? [expected] : []
    );
  });
}

for (const base of ['refs/heads/next', 'refs/remotes/origin/next']) {
  for (const storage of ['current', 'former', 'earlier terms']) {
    it(`enrolls on a qualified lane and retains its entries (${base}, ${storage})`, async () => {
      await using t = await createTestServices();
      const { ctx, p, work, head, manual, finish, input, actor } =
        await enrollment(t, false);
      const { projects, queue, kv } = t.services;
      const before = await projects.update(p.id, {
        defaultBranch: base,
        providerOverrides: {
          land: { enabled: true, baseBranches: [base] },
          review: { enabled: false },
        },
      });
      await manual();
      await finish('APPROVED', { baseCommit: head });
      await control(
        ctx,
        { action: 'add', id: work.id, base, confirmBase: true },
        'owner',
        true
      );
      const legacy = await readLane(ctx, before, base);
      assert.equal(legacy.entries[0].id, work.id);
      if (storage !== 'current') {
        const { formerKey } = await laneFor(ctx, before, base);
        const key = storage === 'former' ? formerKey : 'b'.repeat(64);
        await kv.set(QUEUE_NAMESPACE, key, {
          ...legacy,
          key,
          terms: undefined,
        });
        await kv.delete(QUEUE_NAMESPACE, legacy.key);
      }

      const after = await projects.update(p.id, {
        providerOverrides: {
          land: { enabled: true, baseBranches: [] },
          review: { enabled: false },
        },
      });
      await adoptQueues(ctx, after, base);
      const current = await readLane(ctx, after, 'next');
      for (const target of [
        'next',
        'refs/heads/next',
        'refs/remotes/origin/next',
      ]) {
        const resolved = await laneFor(ctx, after, target);
        assert.equal(resolved.base, base, target);
        assert.equal(resolved.key, current.key, target);
      }
      assert.equal(current.key, legacy.key);
      if (storage !== 'earlier terms') {
        assert.equal(current.terms, legacy.terms);
      }
      assert.equal(current.entries[0].id, work.id);

      const fresh = await queue.enqueue(input, actor);
      const commit = 'c'.repeat(40);
      await finish('Done', {
        baseCommit: head,
        checkedOutBase: 'next',
        commit,
        pushed: true,
        mergeBranch: `vespiary/${fresh.id}`,
      });
      await queue.enqueue(
        { ...input, parentId: fresh.id, kind: 'review' },
        { by: 'person:reviewer' }
      );
      await finish('APPROVED', { baseCommit: commit });
      await discover(ctx);

      const [shown] = await lanes(ctx);
      assert.equal(shown.base, base);
      const entry = shown.entries.find(item => item.id === fresh.id);
      assert.ok(entry);
      assert.equal(entry.branchWarning, undefined);
      const needs = await needsReviewDecision(ctx, current, entry);
      assert.equal(needs, false);
    });
  }
}

for (const [prefix, suffix, evidence, target] of /** @type {const} */ ([
  ['vespiary/', '-backup', 'same tip', 'checkout'],
  ['vespiary-', '-backup', 'same tip', 'checkout'],
  ['vespiary/', '', 'same tip', 'main'],
  ['vespiary-', '', 'same tip', 'main'],
  ['vespiary/', '-r1', 'same tip', 'main'],
  ['vespiary/', '-r1', 'different tip', undefined],
  ['vespiary/', '', 'missing tip', undefined],
  ['vespiary/', '-r1', 'different name', undefined],
  ['vespiary/', '', 'legacy with recorded rerun and matching tip', 'main'],
])) {
  it(`requires exact checkout lineage for enrollment (${prefix}, ${suffix || 'no suffix'}, ${evidence})`, async () => {
    await using t = await createTestServices();
    const { ctx, p, work, head, finish, input, actor } = await enrollment(
      t,
      false
    );
    const { queue, projects, jobs } = t.services;
    const branch = `${prefix}${work.id}${suffix}`;
    const source =
      suffix === '-backup' || evidence === 'different name'
        ? `${prefix}${work.id}`
        : branch;
    await t.store.run('UPDATE jobs SET branch=? WHERE id=?', [source, work.id]);
    const project = await projects.update(p.id, {
      providerOverrides: {
        land: {
          enabled: true,
          baseBranches: ['main', `refs/heads/${branch}`],
          checks: [['npm', 'test']],
          jobChecks: [['npm', 'run', 'test:changed']],
        },
        gitPolicy: { delivery: 'branch' },
        review: { enabled: false },
      },
    });
    const legacy = evidence === 'legacy with recorded rerun and matching tip';
    const child = await queue.enqueue(
      {
        ...input,
        baseRef: `refs/heads/${branch}`,
        metadata: legacy ? { rerunOf: work.id } : undefined,
      },
      actor
    );
    if (legacy) {
      await t.store.run('UPDATE jobs SET enqueue_default=NULL WHERE id=?', [
        child.id,
      ]);
    }
    const selected = await jobChecksFor(t.services, project, child);
    assert.deepEqual(
      selected,
      target === 'checkout' ? [['npm', 'run', 'test:changed']] : undefined
    );
    const commit = 'c'.repeat(40);
    const commits = new Map([
      ['missing tip', undefined],
      ['different tip', 'd'.repeat(40)],
    ]);
    await finish('done', {
      baseCommit: commits.has(evidence) ? commits.get(evidence) : head,
      checkedOutBase: branch,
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
    const bases = await jobs.workBases(project, [child.id]);
    assert.equal(bases.get(child.id), target === 'checkout' ? branch : target);
    const queues = await lanes(ctx);
    assert.deepEqual(
      queues.flatMap(l => l.entries.map(() => l.base)),
      [target === 'checkout' ? `refs/heads/${branch}` : target].filter(Boolean)
    );
  });
}
