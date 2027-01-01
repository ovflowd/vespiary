import assert from 'node:assert/strict';
import { it } from 'node:test';

import { REFUSED } from '#services/refusals.mjs';
import { finish as finishReview } from '#test/review.mjs';
import { createTestServices } from '#test/services.mjs';

import { control } from '../control.mjs';
import { eachQueue } from '../each-queue.mjs';
import { discover } from '../enrollment.mjs';
import { prune } from '../hygiene.mjs';
import { lanes } from '../merge.mjs';
import { digest, policyFor } from '../policy.mjs';
import { tick } from '../processor.mjs';
import { readLane, readWorkLane, saveLane } from '../state.mjs';
import { enrollment } from './merge-helpers.mjs';
import { repository } from './merge-repo.mjs';
import { completeQueuedJob } from './queue-fixture.mjs';

for (const structured of [false, true]) {
  it(`revalidates persisted numbered approvals before enrollment (structured ${structured})`, async () => {
    await using t = await createTestServices();
    const { ctx, p, head, manual, finish } = await enrollment(t, false);
    await manual();
    const approval = structured ? `VERDICT: APPROVED ${head}` : 'APPROVED';
    const review = await finish(approval, { baseCommit: head });
    assert.equal(review.metadata.verdict, 'APPROVED');
    assert.equal(review.metadata.reviewCommit, head);
    const pending = await t.services.kv.keys('merge.reviews');
    assert.equal(pending.length, 1);
    const row = await t.store.get(
      'SELECT review_attempt FROM jobs WHERE id=?',
      [review.id]
    );
    assert.ok(Number(row?.review_attempt) > 0);

    // Keep the approval cached by the previous parser until enrollment.
    const counts = 'Blockers: 1, Minors: 0';
    if (structured) {
      await t.store.run(
        'INSERT INTO job_results (job_id, text, at) VALUES (?, ?, ?)',
        [review.id, `${counts}\n${approval}`, review.finishedAt]
      );
    } else {
      await t.store.run('UPDATE jobs SET result_summary=? WHERE id=?', [
        `${approval}\n${counts}`,
        review.id,
      ]);
    }
    await tick(ctx);
    const lane = await readLane(ctx, p);
    const remaining = await t.services.kv.keys('merge.reviews');
    assert.deepEqual(lane.entries, []);
    assert.deepEqual(remaining, []);
  });
}

for (const autopilot of [true, false]) {
  for (const [declaration, count] of /** @type {const} */ ([
    ['The 1 blocker from R00 is resolved by the new regression test.', 0],
    ['Blockers from the prior review are resolved.', 0],
    ['Summary: 0 blockers (1 blocker from R00 was fixed and verified.)', 0],
    ['0 blockers (2 release blockers from the prior review were resolved.)', 0],
    ['0 blockers (1 blocker was fixed and 1 minor was resolved)', 0],
    [
      '0 blockers (1 minor was fixed, 1 blocker was fixed and verified, and 2 blockers were resolved)',
      0,
    ],
    ['0 blockers (1 blocker was fixed and 1 minor remains)', 1],
    ['0 blockers (1 blocker from R00 was not fixed.)', 1],
    ['0 blockers (1 blocker was fixed and 1 blocker remains)', 1],
    ['0 blockers (2 blockers were fixed and 1 remains)', 1],
    ['1 blocker', 1],
    ['Summary: 0 minors (1 blocker: crash)', 1],
    ['Summary: 0 minors (1 blocker remains: crash)', 1],
    ['2 release blockers — crashes', 1],
    ['0 blockers (notes (Severity: BLOCKER))', 1],
    ['0 minors (Release blocker: yes)', 1],
    ['0 blockers (Severity: minor)', 0],
    ['Blocker count: 0', 0],
    ['Blocker count: 1', 1],
    ['Blockers: 1, Minors: 0', 1],
    ['Blockers: 1 (see below)', 1],
    ['Summary: 1 blocker, 0 minors', 1],
    ['1 blocker (see notes, tests, and logs), 0 minors', 1],
    ['1 blocker (see notes; tests | logs), and 0 minors', 1],
    ['0 blockers (see notes; tests | logs) and 0 minors', 0],
    ['0 minors (see notes, tests, and logs), 0 blockers', 0],
    ['0 minors (see notes, 1 blocker', 1],
    ['Minors: 0 (see notes (and logs), Blockers: 1', 1],
    ['Summary: 0 minors (see notes, 1 blocker', 1],
    ['Minors: 0, Blockers: unknown', 1],
    ['Summary: 0 blockers, 0 minors', 0],
  ])) {
    it(`checks ${declaration} before automatic enrollment (autopilot ${autopilot})`, async () => {
      await using t = await createTestServices();
      const { ctx, p, head, finish, manual } = await enrollment(t, autopilot);
      const { reviews } = t.services;
      if (autopilot) {
        await reviews.tick();
      } else {
        await manual();
      }
      const review = await finish(
        autopilot
          ? `${declaration}\nVERDICT: APPROVED ${head}`
          : `APPROVED\nReviewed commit: ${head}\n${declaration}`,
        { baseCommit: head }
      );
      await reviews.tick();
      const requests = await t.services.kv.keys('merge.reviews');
      assert.equal(requests.length, count ? 0 : 1);
      await tick(ctx);
      const lane = await readLane(ctx, p);
      assert.deepEqual(
        lane.entries.map(entry => entry.review),
        count ? [] : [review.id]
      );
      assert.equal(
        review.metadata.verdict,
        count ? 'review failed' : 'APPROVED'
      );
    });
  }
}

it('asks nobody to land work the queue took, and keeps a newer review alert', async () => {
  await using t = await createTestServices();
  const { ctx, p, work, head, finish } = await enrollment(t);
  const { reviews, eventsLog } = t.services;
  /** @returns {Promise<unknown[]>} The review states that still ask */
  const asking = async () => {
    await eventsLog.sweepAlerts();
    const open = await eventsLog.recent({ alerts: 'open' });

    return open.map(e => e.data.status);
  };
  await reviews.tick();
  await finish(`VERDICT: APPROVED ${head}`, { baseCommit: head });
  await reviews.tick();
  const approved = await asking();
  assert.deepEqual(approved, ['approved']);
  await tick(ctx);
  const queued = await asking();
  assert.deepEqual(queued, []);
  const [past] = await eventsLog.recent({ alerts: 'history', limit: 1 });
  assert.equal(past.data.resolution, 'Joined the merge queue');

  t.clock.advance(1);
  await reviews.observe(p.id, `vespiary/${work.id}`, 'b'.repeat(40));
  const old = await readLane(ctx, p);
  const lane = structuredClone(old);
  await prune(ctx, p, lane);
  assert.equal(lane.entries[0].id, work.id);
  assert.equal(lane.entries[0].state, 'retired');
  await saveLane(ctx, old, lane);
  const moved = await asking();
  assert.deepEqual(moved, ['superseded']);
});

it('keeps an approval open when the queue refuses the work', async () => {
  await using t = await createTestServices();
  const { ctx, p, head, finish } = await enrollment(t);
  const { reviews, eventsLog } = t.services;
  await control(ctx, { action: 'manual', id: p.id }, 'owner', true);
  await reviews.tick();
  await finish(`VERDICT: APPROVED ${head}`, { baseCommit: head });
  await reviews.tick();
  await tick(ctx);
  const lane = await readLane(ctx, p);
  assert.equal(lane.entries.length, 0);
  await eventsLog.sweepAlerts();
  const open = await eventsLog.recent({ alerts: 'open' });
  assert.deepEqual(
    open.map(e => [e.data.status, e.data.cta]),
    [['approved', 'Land']]
  );
});

it('enrolls the adopted retry even when the newer review finished at the same time', async () => {
  await using t = await createTestServices();
  const { ctx, p, work, head, actor, manual, finish } = await enrollment(t);
  const { queue, reviews, jobs } = t.services;
  const first = await manual();
  const lease = await queue.lease({ nodeId: 'node' });
  assert.ok(lease);
  await queue.fail(first.id, lease.leaseToken, {
    error: 'failed',
    retryable: false,
  });
  await manual();
  await finish(`VERDICT: APPROVED ${head}`, { baseCommit: head });
  await queue.retry(first.id, actor);
  await reviews.tick();
  const adopted = await jobs.get(work.id);
  assert.equal(adopted.autopilot?.reviewId, first.id);
  await finish(`VERDICT: APPROVED ${head}`, { baseCommit: head });
  await reviews.tick();
  await tick(ctx);
  await reviews.tick();
  await tick(ctx);
  const lane = await readLane(ctx, p);
  assert.deepEqual(
    lane.entries.map(entry => entry.review),
    [first.id]
  );
});

for (const replacement of ['work', 'review']) {
  it(`discards automatic enrollment superseded by newer ${replacement}`, async () => {
    await using t = await createTestServices();
    const { ctx, p, work, head, input, actor, finish } = await enrollment(t);
    const { queue, kv, reviews } = t.services;
    await reviews.tick();
    const review = await finish(`VERDICT: APPROVED ${head}`, {
      baseCommit: head,
    });
    await reviews.tick();
    const [key] = await kv.keys('merge.reviews');
    const request = await kv.get('merge.reviews', key);
    if (replacement === 'work') {
      const commit = 'b'.repeat(40);
      await queue.enqueue(
        { ...input, parentId: work.id, branch: `vespiary/${work.id}-r1` },
        actor
      );
      await finish('Done', { commit, pushed: true });
      await reviews.tick();
      await finish('APPROVED', { baseCommit: commit });
    } else {
      await queue.enqueue(
        { ...input, kind: 'review', parentId: work.id },
        actor
      );
      await finish(`VERDICT: APPROVED ${head}`, { baseCommit: head });
    }
    await tick(ctx);
    const lane = await readLane(ctx, p);
    assert.deepEqual(lane.entries, []);
    const remaining = await kv.keys('merge.reviews');
    assert.deepEqual(remaining, []);
    assert.deepEqual(request, {
      autopilot: true,
      project: p.id,
      id: work.id,
      head,
      review: review.id,
    });
    if (replacement === 'review') {
      await reviews.tick();
      await reviews.tick();
      await tick(ctx);
      const fresh = await readLane(ctx, p);
      const latest = await t.services.jobs.latestReview(work.id);
      assert.ok(latest && latest.id !== review.id);
      assert.deepEqual(
        fresh.entries.map(entry => entry.review),
        [latest.id]
      );
    }
  });
}

for (const wrongHead of [false, true]) {
  it(`checks a fresh manual approval after stopping autopilot (wrong SHA ${wrongHead})`, async () => {
    await using t = await createTestServices();
    const { ctx, p, work, head, manual, finish } = await enrollment(
      t,
      true,
      true
    );
    await manual();
    const review = await finish('APPROVED', {
      baseCommit: wrongHead ? 'b'.repeat(40) : head,
    });
    const add = () =>
      control(ctx, { action: 'add', id: work.id }, 'owner', true);
    if (wrongHead) {
      await assert.rejects(add(), /exact head/);
    } else {
      await add();
      const lane = await readLane(ctx, p);
      assert.deepEqual(
        lane.entries.map(entry => entry.review),
        [review.id]
      );
    }
  });
}

for (const update of ['push', 'acknowledgement', 'pull request sync']) {
  it(`keeps an exact manual approval eligible after a job ${update}`, async () => {
    await using t = await createTestServices();
    const { ctx, p, work, head, manual, finish, actor } = await enrollment(
      t,
      true,
      false,
      update !== 'push'
    );
    const { jobs, reviews } = t.services;
    await reviews.stop(work.id);
    t.clock.advance(1);
    await manual();
    const review = await finish('APPROVED', { baseCommit: head });
    t.clock.advance(1);
    if (update === 'push') {
      const current = await jobs.get(work.id);
      await jobs.recordPush(current, null);
      await reviews.observe(p.id, String(current.branch), head);
    } else if (update === 'acknowledgement') {
      await jobs.ack([work.id], actor);
    } else {
      await jobs.recordPullState(work.id, 1, { state: 'closed' });
    }
    const updated = await jobs.get(work.id);
    assert.ok(updated.updatedAt > review.createdAt);
    await control(ctx, { action: 'add', id: work.id }, 'owner', true);
    const lane = await readLane(ctx, p);
    assert.deepEqual(
      lane.entries.map(entry => entry.review),
      [review.id]
    );
  });
}

for (const status of ['stopped', 'blocked', 'superseded', 'stuck']) {
  for (const auditRetained of [true, false]) {
    it(`recovers a missing ${status} cutoff after acknowledgement (audit retained ${auditRetained})`, async () => {
      await using t = await createTestServices();
      const { ctx, p, work, head, manual, finish, actor } = await enrollment(t);
      const { jobs, audit } = t.services;
      t.clock.advance(1);
      const cutoff = t.clock.now();
      // Migration 041 has already run, but the older daemon writes no cutoff.
      await t.store.run(
        'UPDATE jobs SET review_status=?, updated_at=? WHERE id=?',
        [status, cutoff, work.id]
      );
      if (auditRetained) {
        await audit.record({
          actor: 'review-autopilot',
          via: 'daemon',
          action: 'review.transition',
          target: work.id,
          data: { status },
        });
      } else {
        await t.store.run(
          `INSERT INTO events (at, type, node_id, subject_kind, subject_id, data)
           VALUES (?, 'job.review', ?, 'job', ?, ?)`,
          [cutoff, t.nodeId, work.id, JSON.stringify({ status })]
        );
      }
      t.clock.advance(1);
      await manual();
      const review = await finish('APPROVED', { baseCommit: head });
      t.clock.advance(1);
      await jobs.ack([work.id], actor);
      const acknowledged = await jobs.get(work.id);
      assert.ok(acknowledged.updatedAt > review.createdAt);
      // Simulate the legacy completion path, which recorded no cutoff.
      await t.store.run('UPDATE jobs SET review_cutoff_at=NULL WHERE id=?', [
        work.id,
      ]);

      await control(ctx, { action: 'add', id: work.id }, 'owner', true);
      const lane = await readLane(ctx, p);
      assert.deepEqual(
        lane.entries.map(entry => entry.review),
        [review.id]
      );
      const recovered = await jobs.get(work.id);
      assert.equal(recovered.autopilot?.reviewCutoffAt, cutoff);
    });
  }
}

for (const terminal of ['stopped', 'blocked']) {
  it(`enrolls a fresh manual approval after the loop is ${terminal}`, async () => {
    await using t = await createTestServices();
    const { ctx, p, work, head, manual, finish } = await enrollment(t);
    const { projects, reviews, jobs, kv } = t.services;
    await projects.update(p.id, {
      providerOverrides: {
        mergeQueue: { enabled: true, queueReviewedWork: true },
        review: { autoFix: terminal !== 'blocked' },
      },
    });
    if (terminal === 'stopped') {
      await reviews.stop(work.id);
    } else {
      await reviews.tick();
      await finish(`BLOCKER: Broken save\nVERDICT: CHANGES REQUESTED ${head}`, {
        baseCommit: head,
      });
      await reviews.tick();
    }
    const root = await jobs.get(work.id);
    assert.equal(root.autopilot?.status, terminal);
    await manual();
    const review = await finish('APPROVED', { baseCommit: head });
    const requests = await kv.keys('merge.reviews');
    assert.deepEqual(requests, [`${review.finishedAt}-${review.id}`]);
    await tick(ctx);
    const lane = await readLane(ctx, p);
    assert.deepEqual(
      lane.entries.map(entry => [entry.head, entry.review]),
      [[head, review.id]]
    );
    await manual();
    await assert.rejects(
      control(ctx, { action: 'add', id: work.id }, 'owner', true),
      /Latest review must approve this exact head/
    );
  });
}

it('resolves job-scoped controls to the matching lane and rejects ambiguity', async () => {
  await using t = await createTestServices();
  const { ctx, p: original, work, head } = await enrollment(t, false);
  const p = await t.services.projects.update(original.id, {
    providerOverrides: {
      mergeQueue: { enabled: true, baseBranches: ['main', 'next'] },
    },
  });
  const put = async (/** @type {string} */ base) => {
    const lane = await readLane(ctx, p, base);
    const entries = [
      {
        id: work.id,
        state: 'waiting',
        depends: [],
        priority: 0,
        head,
        review: 'review',
        reviewedAt: t.clock.now(),
      },
    ];
    await saveLane(ctx, lane, { ...lane, entries });
  };
  await put('next');
  await control(
    ctx,
    { action: 'priority', id: work.id, priority: 7 },
    'owner',
    true
  );
  const next = await readLane(ctx, p, 'next');
  assert.equal(next.entries[0]?.priority, 7);

  await put('main');
  const remove = { action: /** @type {const} */ ('remove'), id: work.id };
  await assert.rejects(
    control(ctx, remove, 'owner', true),
    /Specify the target branch/
  );
  await control(ctx, { ...remove, base: 'main' }, 'owner', true);
  await control(ctx, remove, 'owner', true);
  const removed = await readLane(ctx, p, 'next');
  assert.equal(removed.entries[0]?.state, 'removed');
});

for (const state of ['waiting', 'unknown: verify']) {
  it(`keeps an existing fallback lane when the literal branch appears (${state})`, async () => {
    await using t = await createTestServices();
    const { ctx, p: original } = await enrollment(t, false);
    const repo = await repository(t.paths.home);
    const { projects, queue } = t.services;
    const p = await projects.update(original.id, {
      source: repo.source,
      defaultBranch: 'origin/main',
    });
    const actor = { by: 'test' };
    const input = { project: p.id, title: 'work', prompt: 'edit' };
    const work = await queue.enqueue(input, actor);
    const finish = completeQueuedJob(queue, p.source);
    await finish('Done', {
      commit: repo.head,
      checkedOutBase: 'main',
      mergeBranch: `vespiary/${work.id}`,
      pushed: true,
    });
    await queue.enqueue({ ...input, kind: 'review', parentId: work.id }, actor);
    await finish('APPROVED', { baseCommit: repo.head });
    await eachQueue(ctx, async () => {}, undefined, true);
    await discover(ctx);
    const lane = await readLane(ctx, p);
    assert.equal(lane.base, 'main');
    assert.equal(lane.entries[0]?.id, work.id);
    await saveLane(ctx, lane, {
      ...lane,
      entries: [{ ...lane.entries[0], state }],
    });

    await repo.run('branch', 'origin/main', 'main');
    /** @type {string[]} */
    const visited = [];
    await eachQueue(
      ctx,
      async (_ctx, _p, base) => {
        visited.push(base);
      },
      undefined,
      true
    );
    const after = await policyFor(ctx, p);
    assert.deepEqual(after.bases, ['origin/main']);
    assert.deepEqual(visited, ['origin/main', 'main']);
    const listed = await lanes(ctx);
    assert.equal(
      listed.find(item => item.base === 'main')?.entries[0]?.state,
      state
    );
    const explicit = await readWorkLane(ctx, p, work.id, 'main');
    const inferred = await readWorkLane(ctx, p, work.id);
    assert.equal(explicit.entries[0]?.state, state);
    assert.equal(inferred.key, explicit.key);
    assert.equal(explicit.key, lane.key);
    if (state === 'unknown: verify') {
      await assert.rejects(
        control(
          ctx,
          { action: 'resume', id: p.id, base: 'main' },
          'owner',
          true
        ),
        /needs reconciliation/
      );
    } else {
      await control(
        ctx,
        { action: 'priority', id: work.id, base: 'main', priority: 7 },
        'owner',
        true
      );
      const changed = await readLane(ctx, p, 'main');
      assert.equal(changed.entries[0]?.priority, 7);
    }
  });
}

for (const [builtFor, hosted, rerun] of /** @type {const} */ ([
  ['main', 'main', false],
  ['main', 'origin/main', false],
  ['origin/main', 'origin/main', false],
  ['main', 'main', true],
  ['main', 'origin/main', true],
])) {
  it(`defers the landing alert until target verification (built for ${builtFor}, host selects ${hosted}, rerun ${rerun})`, async () => {
    await using t = await createTestServices();
    const { ctx, p: original } = await enrollment(t, false);
    const repo = await repository(t.paths.home);
    const { jobs, kv, projects, queue, reviews } = t.services;
    if (hosted === 'origin/main') {
      await repo.run('branch', hosted, 'main');
    }
    const p = await projects.update(original.id, {
      source: repo.source,
      defaultBranch: 'origin/main',
      providerOverrides: {
        mergeQueue: { enabled: true },
        review: { enabled: true, convergence: 'strict' },
      },
    });
    const first = await queue.enqueue(
      {
        project: p.id,
        title: 'work',
        prompt: 'edit',
        baseRef: builtFor,
      },
      { by: 'test' }
    );
    const finish = completeQueuedJob(queue, p.source);
    let work = first;
    if (rerun) {
      await finish('Original run', {});
      work = await queue.rerun(first.id, { by: 'test' });
    }
    await finish('Done', {
      commit: repo.head,
      checkedOutBase: builtFor,
      mergeBranch: `vespiary/${work.id}`,
      pushed: true,
    });
    await reviews.tick();
    const review = await finishReview(t, `VERDICT: APPROVED ${repo.head}`, {
      mergeSource: digest(p.source),
      baseCommit: repo.head,
    });
    await reviews.tick();

    const alertCount = () =>
      t
        .eventsOf('alert')
        .filter(
          event =>
            event.data.workId === work.id && event.data.text === 'Ready to land'
        ).length;
    const pending = await jobs.get(work.id);
    assert.equal(pending.autopilot?.status, 'approved');
    assert.equal(pending.autopilot.root, work.id);
    const row = await t.store.get(
      'SELECT review_series_id FROM jobs WHERE id=?',
      [work.id]
    );
    assert.equal(row?.review_series_id ?? work.id, first.id);
    assert.match(
      pending.autopilot?.reason ?? '',
      /Waiting for the host to verify/
    );
    await discover(ctx);
    const requests = await kv.keys('merge.reviews');
    assert.equal(requests.length, 1);
    assert.equal(alertCount(), 0);

    await eachQueue(ctx, async () => {}, undefined, true);
    await discover(ctx);
    await discover(ctx);
    const resolved = await jobs.get(work.id);
    const lane = await readLane(ctx, p);
    const refused = await kv.get(REFUSED, review.id);
    assert.equal(resolved.autopilot?.status, 'approved');
    assert.equal(lane.base, hosted);
    if (builtFor === hosted) {
      assert.equal(resolved.autopilot?.reason, undefined);
      assert.equal(lane.entries[0]?.id, work.id);
      assert.equal(alertCount(), 1);
      assert.equal(refused, undefined);
    } else {
      assert.match(
        resolved.autopilot?.reason ?? '',
        /Built for main.*does not serve this branch/
      );
      assert.equal(refused, resolved.autopilot?.reason);
      assert.deepEqual(lane.entries, []);
      assert.equal(alertCount(), 0);
    }
  });
}

for (const scenario of [
  'automatic',
  'manual',
  'manual at pickup',
  'unrelated',
  'wrong checkout',
]) {
  it(`honors retained lane replacement eligibility (${scenario})`, async () => {
    await using t = await createTestServices();
    const { ctx, p: original } = await enrollment(t, false);
    const repo = await repository(t.paths.home);
    const { kv, projects, queue } = t.services;
    const p = await projects.update(original.id, {
      source: repo.source,
      defaultBranch: 'origin/main',
      providerOverrides: {
        mergeQueue: { enabled: true, queueReviewedWork: scenario === 'manual' },
        review: { enabled: false },
      },
    });
    const actor = { by: 'owner' };
    const input = { project: p.id, title: 'work', prompt: 'edit' };
    const work = await queue.enqueue(input, actor);
    const finish = completeQueuedJob(queue, p.source);
    await finish('Done', {
      commit: repo.head,
      checkedOutBase: 'main',
      mergeBranch: `vespiary/${work.id}`,
      pushed: true,
    });
    await queue.enqueue({ ...input, kind: 'review', parentId: work.id }, actor);
    await finish('APPROVED', { baseCommit: repo.head });
    await eachQueue(ctx, async () => {}, undefined, true);
    await control(ctx, { action: 'automatic', id: p.id }, 'owner', true);
    await discover(ctx);

    const lane = await readLane(ctx, p, 'main');
    await saveLane(ctx, lane, {
      ...lane,
      automatic: scenario !== 'manual',
      entries: [{ ...lane.entries[0], state: 'failed' }],
    });
    await repo.run('branch', 'origin/main', 'main');
    await eachQueue(ctx, async () => {}, undefined, true);
    const current = await readLane(ctx, p);
    assert.equal(current.base, 'origin/main');

    let fix;
    if (scenario === 'unrelated') {
      fix = await queue.enqueue(
        { ...input, baseRef: 'main', metadata: { mergeFix: work.id } },
        actor
      );
    } else {
      await control(ctx, { action: 'fix', id: work.id }, 'owner', true);
      const failed = await readLane(ctx, p, 'main');
      assert.ok(failed.entries[0]?.fix);
      fix = await t.services.jobs.get(failed.entries[0].fix);
    }
    const head = 'b'.repeat(40);
    await finish('Done', {
      commit: head,
      checkedOutBase: scenario === 'wrong checkout' ? 'origin/main' : 'main',
      mergeBranch: fix.branch ?? `vespiary/${fix.id}`,
      pushed: true,
    });
    await queue.enqueue({ ...input, kind: 'review', parentId: fix.id }, actor);
    const review = await finish('APPROVED', { baseCommit: head });
    const pending = await kv.keys('merge.reviews');
    // A node does not move work, also not out of a queue: the job asks for
    // `main`, so a checkout it reports as `origin/main` changes nothing.
    const joins = ['automatic', 'manual at pickup', 'wrong checkout'];
    assert.equal(pending.length, joins.includes(scenario) ? 1 : 0);
    if (scenario === 'manual at pickup') {
      await control(
        ctx,
        { action: 'manual', id: p.id, base: 'main' },
        'owner',
        true
      );
    }
    await discover(ctx);
    if (scenario === 'manual at pickup') {
      const refused = await kv.get(REFUSED, review.id);
      assert.equal(refused, 'Enable automatic enrollment for this merge queue');
    }
    const after = await readLane(ctx, p, 'main');
    const predecessor = after.entries.find(entry => entry.id === work.id);
    const replaces = ['automatic', 'wrong checkout'].includes(scenario);
    assert.equal(predecessor?.state, replaces ? 'superseded' : 'failed');
    assert.equal(predecessor?.supersededBy, replaces ? fix.id : undefined);
    const literal = await readLane(ctx, p);
    assert.deepEqual(literal.entries, []);
  });
}
