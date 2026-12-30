import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { createSourceRepo, git } from '#test/executor.mjs';
import {
  block,
  by,
  finding,
  finish,
  head,
  next,
  awaitRetry,
  paths,
  report,
  setup,
} from '#test/review.mjs';
import { createTestServices } from '#test/services.mjs';

import { startTieBreak, startTriage } from './review-fixture.mjs';

it('recovers missing review evidence from the pinned diff on the leader', async t => {
  const source = await createSourceRepo();
  t.after(() => rm(source, { recursive: true, force: true, maxRetries: 3 }));
  const baseCommit = git(source, ['rev-parse', 'HEAD']);
  await mkdir(join(source, 'src'));
  await writeFile(join(source, paths[0]), 'feature');
  await writeFile(join(source, 'a b'), 'second');
  git(source, ['add', '.']);
  git(source, ['commit', '-m', 'two paths']);
  const commit = git(source, ['rev-parse', 'HEAD']);
  const files = ['a b', ...paths];
  const complete = report(commit, [], files);
  for (const [name, text, verdict] of [
    ['approval', complete, 'APPROVED'],
    ['blocker', report(commit, [finding()], [0, 1]), 'CHANGES REQUESTED'],
    ['missing path', report(commit, []), 'review failed'],
    ['unknown path', report(commit, [], ['other', ...paths]), 'review failed'],
    ['wrong head', report(next, [], files), 'review failed'],
    ['unavailable base', complete, 'review failed'],
  ]) {
    await t.test(name, async () => {
      await using db = await createTestServices();
      const { projects, reviews, queue, jobs } = db.services;
      const root = await setup(db, { convergence: 'converge' }, 'topic', {
        checkout: {
          commit,
          baseCommit: name === 'unavailable base' ? head : baseCommit,
        },
      });
      await projects.update(root.projectId, { source });
      await reviews.tick();
      const lease = await queue.lease({ nodeId: 'node' });
      assert.ok(lease);
      const review = await queue.complete(lease.id, lease.leaseToken, {
        resultText: text,
        metadata: { baseCommit: commit },
      });
      assert.equal(review.metadata.verdict, verdict);
      if (name === 'unavailable base') {
        assert.match(
          review.metadata.reviewFailure,
          /update the executor node/i
        );
      } else {
        assert.deepEqual(review.metadata.reviewFiles, files);
      }
      const saved = await jobs.latestReview(root.id);
      assert.equal(saved?.metadata.verdict, verdict);
      await reviews.tick();
      const work = await jobs.get(root.id);
      assert.equal(work.autopilot?.history?.[0].verdict, verdict);
    });
  }
});

it('repairs missing inspection evidence and files a downgraded finding against the pinned head', async () => {
  await using t = await createTestServices();
  const root = await setup(t, { convergence: 'converge' });
  const { reviews, queue, jobs, followups } = t.services;
  await reviews.tick();
  await finish(
    t,
    block('vespiary-review', {
      version: 1,
      head,
      status: 'complete',
      findings: [],
    })
  );
  await reviews.tick();
  await awaitRetry(t, 15000);
  const [repair] = await queue.list();
  assert.match(repair.prompt, /inspected/);
  assert.match(repair.prompt, /missing or invalid structured findings block/);
  await finish(t, report(head, [finding()]));
  await reviews.tick();
  const [fix] = await queue.list();
  assert.equal(fix.title, 'Fix work');
  assert.equal(fix.autopilot?.root, root.id);
  await assert.rejects(
    queue.enqueue(
      {
        project: root.projectId,
        parentId: root.id,
        title: 'duplicate',
        prompt: 'edit',
      },
      by
    ),
    /already manages/
  );
  await finish(t, 'B1 fixed: tests/save.test.mjs', { commit: next });
  await reviews.tick();
  const [verification] = await queue.list();
  assert.equal(verification.metadata.reviewBase, head);
  assert.ok(verification.prompt.includes(`against ${head}`));
  await finish(
    t,
    report(next, [
      finding({ class: 'stale-write', reachable: 'multi-actor race' }),
      finding({
        class: 'stale-write',
        reachable: 'multi-actor race',
        location: { ...finding().location, file: 'src/other.mjs' },
      }),
    ]),
    { baseCommit: next }
  );
  await reviews.tick();
  const approved = await jobs.get(root.id);
  assert.equal(approved.autopilot?.approvedSha, next);
  assert.deepEqual(approved.autopilot?.counts, [1, 0]);
  assert.equal(
    approved.autopilot?.history?.at(-1)?.findings?.[0].rule,
    'concurrent-actors'
  );
  const scope = { projects: [root.projectId] };
  const open = await followups.counts(scope);
  const hidden = await followups.counts({ projects: [] });
  assert.deepEqual(open, { person: 0, agents: 2 });
  assert.deepEqual(hidden, { person: 0, agents: 0 });
  const page = await followups.list(scope, { limit: 2 });
  assert.equal(page.items.length, 2);
  const [item, exported] = page.items;
  await followups.update(scope, exported.id, 'owner', {
    issueUrl: 'https://github.com/example/repo/issues/1',
  });
  const afterExport = await followups.counts(scope);
  assert.equal(afterExport.agents, 1);
  const unexported = await followups.list(scope, { limit: 2 });
  assert.deepEqual(
    unexported.items.map(entry => entry.id),
    [item.id]
  );
  await assert.rejects(followups.get({ projects: [] }, item.id), /not found/);
  assert.equal(item.issueUrl, null);
  const queued = await followups.queueJob(scope, [item.id], { by: 'owner' });
  const job = await jobs.get(queued.jobId);
  assert.ok(job.prompt.includes(item.finding.suggestion));
  const afterQueue = await followups.counts(scope);
  assert.equal(afterQueue.agents, 0);
  const unclaimed = await followups.list(scope, { limit: 2 });
  assert.deepEqual(unclaimed.items, []);
  await assert.rejects(
    followups.queueJob(scope, [item.id], { by: 'owner' }),
    /open/
  );
  const dismissed = await followups.update(scope, item.id, 'owner', {
    reason: 'Covered elsewhere',
  });
  assert.equal(dismissed.jobId, queued.jobId);
  assert.equal(dismissed.dismissalReason, 'Covered elsewhere');
  assert.equal(dismissed.dismissedBy, 'owner');
  assert.ok(dismissed.dismissedAt);
  const count = await followups.counts(scope);
  assert.equal(count.agents, 0);
});

it('backs off twice before marking a failed fix stuck', async () => {
  await using t = await createTestServices();
  const root = await setup(t, { convergence: 'converge' });
  const { reviews, queue, jobs } = t.services;
  await reviews.tick();
  await finish(t, report(head, [finding()]));
  await reviews.tick();
  for (const delay of [15000, 30000, 0]) {
    const job = await queue.lease({ nodeId: 'node' });
    assert.ok(job);
    await queue.fail(job.id, job.leaseToken, {
      error: 'runner failed',
      retryable: false,
    });
    await reviews.tick();
    if (delay) {
      const queued = await queue.list({ state: 'queued' });
      assert.equal(queued.length, 0);
      t.clock.advance(delay);
      await reviews.tick();
    }
  }
  const stuck = await jobs.get(root.id);
  assert.equal(stuck.autopilot?.status, 'stuck');
  assert.ok(
    t
      .eventsOf('alert')
      .some(event => /two retries/.test(String(event.data.text)))
  );
});

it('stops automatic repairs after three invalid contracts', async () => {
  await using t = await createTestServices();
  const root = await setup(t, { convergence: 'converge' });
  const { reviews, jobs, queue } = t.services;
  await reviews.tick();
  await finish(t, 'missing contract');
  await reviews.tick();
  await awaitRetry(t, 15000);
  await finish(t, report(next, []));
  await reviews.tick();
  await awaitRetry(t, 30000);
  await finish(t, report(next, []));
  await reviews.tick();
  const waiting = await jobs.get(root.id);
  assert.match(
    waiting.autopilot?.reason ?? '',
    /Invalid review output. Reported head differs from the pinned head/
  );
  const pending = await queue.list({ state: 'queued' });
  assert.equal(pending.length, 0);
});

it('releases the same-head slot when review or triage exhausts its retries', async t => {
  for (const stage of ['review', 'triage']) {
    await t.test(stage, async () => {
      await using db = await createTestServices();
      let root;
      if (stage === 'triage') {
        const started = await startTriage(db);
        root = started.root;
      } else {
        root = await setup(db, { convergence: 'converge' });
      }
      const { reviews, queue, jobs } = db.services;
      await reviews.tick();
      for (const delay of [15000, 30000, 0]) {
        const lease = await queue.lease({ nodeId: 'node' });
        assert.ok(lease);
        const parked = await queue.fail(lease.id, lease.leaseToken, {
          error: 'Transient reviewer failure',
          retryable: true,
        });
        assert.equal(parked.state, 'parked');
        await reviews.tick();
        if (delay) {
          db.clock.advance(delay);
          await reviews.tick();
        } else {
          const retired = await jobs.get(lease.id);
          assert.equal(retired.state, 'cancelled');
        }
      }
      const saved = await jobs.get(root.id);
      assert.equal(saved.autopilot?.status, 'stuck');
      const fresh = await queue.enqueue(
        {
          project: root.projectId,
          parentId: root.id,
          kind: 'review',
          title: 'Manual review',
          prompt: 'Review the saved commit',
        },
        by
      );
      assert.equal(fresh.baseRef, head);
    });
  }
});

it('gives a review or triage that loses its nodes no second set of free retries', async t => {
  for (const stage of ['review', 'triage']) {
    await t.test(stage, async () => {
      const LEASE_MS = 60_000;
      await using db = await createTestServices({
        queue: { leaseTtlMs: LEASE_MS, backoffMs: () => 0 },
      });
      const start = stage === 'triage' ? startTriage : setup;
      const started = await start(db, { convergence: 'converge' });
      const { id } = 'root' in started ? started.root : started;
      const { reviews, queue, jobs } = db.services;
      let runs = 0;
      for (let tick = 0; tick < 50; tick++) {
        await reviews.tick();
        const lease = await queue.lease({ nodeId: 'node' });
        runs += Number(Boolean(lease));
        db.clock.advance(LEASE_MS + 1);
        await queue.reclaimExpired();
      }
      assert.equal(runs, 4);
      const { autopilot } = await jobs.get(id);
      assert.equal(autopilot?.status, 'stuck');
      assert.match(
        autopilot?.reason ?? '',
        /failed after 3 lost connections\. A node lost its connection/
      );
    });
  }
});

it('expires queued continuations when the saved commit node stays offline', async t => {
  for (const stage of ['review', 'fix', 'triage']) {
    await t.test(stage, async () => {
      await using db = await createTestServices();
      const { reviews, queue, jobs, projects, settings, nodes } = db.services;
      await settings.update('swarm', { fallbacks: ['claude'] });
      const project = await projects.create({
        name: 'local-only',
        sourceKind: 'git',
        source: 'https://example.org/org/repo.git',
        defaultBranch: 'main',
        pushBranches: false,
        providerOverrides: {
          review: {
            convergence: 'converge',
            softLimit: stage === 'triage' ? 1 : 4,
          },
        },
      });
      const root = await queue.enqueue(
        { project: project.id, title: 'Work', prompt: 'Edit' },
        by
      );
      await nodes.register({
        id: 'node',
        name: 'box',
        role: 'member',
        version: '1',
      });
      await finish(db, 'saved', { commit: head, commits: 1, pushed: false });
      await reviews.tick();
      if (stage !== 'review') {
        await finish(db, report(head, [finding()]));
        await reviews.tick();
      }
      const [child] = await queue.list({ state: 'queued' });
      assert.equal(child.nodeAffinity, 'node');
      db.clock.advance(200000);
      await nodes.heartbeat('node');
      await reviews.tick();
      const queued = await jobs.get(child.id);
      assert.equal(queued.state, 'queued');
      db.clock.advance(200000);
      await reviews.tick();
      const saved = await jobs.get(root.id);
      const pilot = saved.autopilot;
      assert.equal(pilot?.status, 'stuck');
      assert.match(pilot?.reason ?? '', new RegExp(`${head} on node box`));
      const retired = await jobs.get(child.id);
      assert.equal(retired.state, 'cancelled');
    });
  }
});

for (const stage of ['review', 'triage', 'tie-break']) {
  for (const autoFix of [true, false]) {
    if (stage === 'tie-break' && !autoFix) {
      continue;
    }
    it(`handles stale ${stage} with autoFix ${autoFix}`, async () => {
      await using t = await createTestServices();
      const { reviews, jobs, queue } = t.services;
      let root;
      if (stage === 'triage') {
        ({ root } = await startTriage(t, { autoFix }));
      } else if (stage === 'tie-break') {
        ({ root } = await startTieBreak(t, true));
      } else {
        root = await setup(t, { autoFix });
        await reviews.tick();
      }
      const lease = await queue.lease({ nodeId: 'node' });
      assert.ok(lease);
      await queue.fail(lease.id, lease.leaseToken, {
        retryable: false,
        error: 'blocked: stale base (abc)',
      });
      await reviews.tick();
      const saved = await jobs.get(root.id);
      assert.equal(saved.autopilot?.status, autoFix ? 'fixing' : 'blocked');
      assert.equal(saved.autopilot?.triageId, undefined);
      const queued = await queue.list();
      assert.equal(queued.length, Number(autoFix));
      if (autoFix) {
        assert.equal(queued[0].mode, 'rw');
        await finish(t, 'refreshed', { commit: next });
        await reviews.tick();
        const [review] = await queue.list();
        assert.equal(review.metadata.reviewCommit, next);
      }
    });
  }
}

it('replaces an incremental fix approval with a review from the original base', async () => {
  await using t = await createTestServices();
  const baseCommit = 'c'.repeat(40);
  const root = await setup(t, { convergence: 'converge' }, 'topic', {
    checkout: { commit: head, baseCommit },
  });
  const { reviews, queue, kv, jobs } = t.services;
  await reviews.tick();
  await finish(t, report(head, [finding()]));
  await reviews.tick();
  await finish(t, 'B1 fixed: regression test', {
    commit: next,
    baseCommit: head,
  });
  await reviews.tick();
  const [old] = await queue.list();
  await t.store.run('UPDATE jobs SET metadata=? WHERE id=?', [
    JSON.stringify({ ...old.metadata, reviewBase: head }),
    old.id,
  ]);
  await finish(t, report(next, []), { baseCommit: next });
  await reviews.tick();
  const [full] = await queue.list();
  assert.equal(full.metadata.reviewBase, baseCommit);
  assert.equal(full.metadata.reviewCommit, next);
  const pending = await kv.keys('merge.reviews');
  assert.equal(pending.length, 0);
  await finish(t, report(next, []), { baseCommit: next });
  await reviews.tick();
  const done = await jobs.get(root.id);
  assert.equal(done.autopilot?.status, 'approved');
  assert.equal(done.autopilot?.reviewId, full.id);
});

it('reports a missing original base instead of enrolling an incomplete fix', async () => {
  await using t = await createTestServices();
  const { projects, queue, reviews, jobs, kv } = t.services;
  const project = await projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: 'https://example.org/repo.git',
    defaultBranch: 'main',
    pushBranches: true,
    providerOverrides: {
      mergeQueue: { enabled: true },
      review: { convergence: 'converge' },
    },
  });
  const root = await queue.enqueue(
    { project: project.id, title: 'work', prompt: 'edit' },
    by
  );
  await finish(t, 'done', { commit: head, pushed: true });
  await reviews.tick();
  await finish(t, report(head, [finding()]));
  await reviews.tick();
  await finish(t, 'B1 fixed: regression test', {
    commit: next,
    baseCommit: head,
    pushed: true,
  });
  await reviews.tick();
  await finish(t, report(next, []), { baseCommit: next });
  await reviews.tick();
  const done = await jobs.get(root.id);
  assert.equal(done.autopilot?.status, 'blocked');
  assert.match(String(done.autopilot?.reason), /Missing original base/);
  const pending = await kv.keys('merge.reviews');
  assert.equal(pending.length, 0);
});
