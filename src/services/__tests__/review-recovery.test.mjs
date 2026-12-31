import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { runAgain } from '#services/queue/rerun.mjs';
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
import { createProject, createTestServices } from '#test/services.mjs';

import { startTieBreak, startTriage } from './review-fixture.mjs';

/** @import {Job} from '#services/types.d.ts' */
/** @import {TestServices} from '#test/types.d.ts' */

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

it('replaces a review missing inspection evidence and files a downgraded finding against the pinned head', async () => {
  await using t = await createTestServices();
  const root = await setup(t, { convergence: 'converge' });
  const { reviews, queue, jobs, followups } = t.services;
  await t.services.settings.update('swarm', { fallbacks: ['claude'] });
  await reviews.tick();
  const incomplete = await finish(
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
  assert.notEqual(repair.provider, incomplete.provider);
  assert.match(repair.prompt, /R00 full review/);
  assert.match(repair.prompt, /Invalid inspected \(invalid_type\)\./);
  assert.ok(repair.prompt.includes(JSON.stringify(paths)));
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

/**
 * @param {TestServices} t - Review store
 * @param {string} resultText - Refused report
 * @param {string[]} labels - Runner labels
 */
async function finishContractAttempt(t, resultText, labels) {
  const { queue } = t.services;
  const lease = await queue.lease({ nodeId: 'node', labels });
  assert.ok(lease);
  await queue.complete(lease.id, lease.leaseToken, {
    resultText,
    metadata: { baseCommit: head, reviewFiles: paths },
  });
}

/**
 * @param {TestServices} t - Review store
 * @param {string[]} [labels] - Runner labels
 * @returns {Promise<Job>} Last queued retry
 */
async function lastContractRetry(t, labels = []) {
  const { reviews, queue } = t.services;
  await reviews.tick();
  await finishContractAttempt(t, 'missing contract', labels);
  await reviews.tick();
  await awaitRetry(t, 15000, labels);
  await finishContractAttempt(t, report(next, []), labels);
  await reviews.tick();
  await awaitRetry(t, 30000, labels);
  const [last] = await queue.list({ state: 'queued' });
  assert.ok(last);
  assert.match(last.prompt, /Reported head differs from the pinned head/);
  return last;
}

/**
 * @param {TestServices} t - Review store
 * @returns {Promise<Job>} Fresh copy of a refused review
 */
async function freshReview(t) {
  const { reviews, queue } = t.services;
  const last = await lastContractRetry(t);
  await finish(t, report(next, []));
  await reviews.tick();
  const pending = await queue.list({ state: 'queued' });
  assert.deepEqual(pending, []);
  t.clock.advance(1);
  const before = await reviews.metrics(null);
  assert.equal(before.items[0].refusedReviewId, last.id);
  return queue.rerun(last.id, by);
}

it('queues a leaseable final refused-report retry', async t => {
  for (const [
    name,
    pinned,
    arch,
    first,
    alternative,
    down,
  ] of /** @type {const} */ ([
    [
      'pinned Mac reporting MLX unavailable, alternate Ollama model',
      true,
      'arm64',
      'mlx:local',
      'alternate',
      'mlx',
    ],
    [
      'pinned Intel Mac, MLX first, alternate Ollama model',
      true,
      'x64',
      'mlx',
      'alternate',
    ],
    [
      'pinned Mac, Claude first, alternate Ollama model',
      true,
      'arm64',
      'claude',
      'alternate',
    ],
    [
      'pinned Mac, Claude first, no alternate model',
      true,
      'arm64',
      'claude',
      null,
    ],
    [
      'published work with Mac-only label, Claude first',
      false,
      'arm64',
      'claude',
      'alternate',
    ],
  ])) {
    await t.test(name, async () => {
      await using db = await createTestServices();
      const { nodes, projects, queue, settings } = db.services;
      await nodes.register({
        id: 'node',
        name: 'Mac',
        role: 'member',
        version: '1',
        platform: 'darwin',
        capabilities: ['agents'],
        labels: ['mac'],
      });
      await nodes.heartbeat('node', { stats: { arch } });
      await nodes.register({
        id: 'linux',
        name: 'Linux',
        role: 'member',
        version: '1',
        platform: 'linux',
      });
      const project = await createProject(db.services);
      await projects.update(project.id, {
        ...(pinned ? {} : { labels: ['mac'] }),
        providerOverrides: {
          review: {
            convergence: 'converge',
            reviewer: { provider: 'ollama', model: 'original' },
          },
        },
      });
      await settings.update('swarm', { fallbacks: [first] });
      if (down) {
        const providers = await settings.get('providers');
        await settings.update('providers', {
          ...providers,
          mlx: { ...providers.mlx, enabled: true },
        });
      }
      if (alternative) {
        const providers = await settings.get('providers');
        await settings.update('providers', {
          ...providers,
          ollama: { ...providers.ollama, preferredModels: [alternative] },
        });
      }
      const unavailable = down ? { [down]: 'is unavailable' } : undefined;
      if (unavailable) {
        await queue.lease({ nodeId: 'node', labels: ['mac'], unavailable });
      }
      const root = await queue.enqueue(
        {
          project: project.id,
          title: 'work',
          prompt: 'edit',
          branch: 'topic',
          nodeAffinity: pinned ? 'node' : null,
          provider: 'ollama',
          model: 'original',
        },
        by
      );
      const lease = await queue.lease({ nodeId: 'node', labels: ['mac'] });
      assert.equal(lease?.id, root.id);
      assert.ok(lease);
      await queue.complete(lease.id, lease.leaseToken, {
        resultText: 'done',
        metadata: { commit: head, commits: 1, pushed: true },
      });
      const last = await lastContractRetry(db, ['mac']);
      assert.equal(last.nodeAffinity, pinned ? 'node' : null);
      assert.equal(last.provider, 'ollama');
      assert.equal(last.model, alternative ?? 'original');
      const linux = await queue.lease({ nodeId: 'linux' });
      assert.equal(linux, null);
      const review = await queue.lease({
        nodeId: 'node',
        labels: ['mac'],
        providerLimits: { mlx: arch === 'x64' ? 0 : 1, ollama: 1 },
      });
      assert.equal(review?.id, last.id);
      assert.ok(review);
      const result = await queue.complete(review.id, review.leaseToken, {
        resultText: report(head, []),
        metadata: { baseCommit: head, reviewFiles: paths },
      });
      assert.equal(result.metadata.verdict, 'APPROVED');
    });
  }
});

it('preserves the report format across verified fresh-review reruns', async t => {
  for (const reruns of [0, 1, 2]) {
    await t.test(`Run again after ${reruns} refused fresh copies`, async () => {
      await using db = await createTestServices();
      const root = await setup(db, { convergence: 'converge' });
      const { reviews, jobs, queue, settings } = db.services;
      await settings.update('swarm', { fallbacks: ['claude'] });
      let fresh = await freshReview(db);
      assert.equal(fresh.provider, 'claude');
      assert.equal(fresh.parentId, root.id);
      const waiting = await jobs.get(root.id);
      assert.match(
        waiting.autopilot?.reason ?? '',
        /Review report refused after two retries. Reported head differs from the pinned head.*fresh review/
      );
      for (let attempt = 0; attempt < reruns; attempt++) {
        const refused = await finish(db, 'missing contract');
        assert.equal(refused.metadata.verdict, 'review failed');
        const nextRun = await runAgain(
          db.services,
          fresh.id,
          { actor: by },
          async input => {
            const job = await queue.enqueue(input, by);
            return { job, approvalRef: null };
          }
        );
        assert.equal(nextRun.mode, 'new');
        fresh = nextRun.job;
        assert.equal(fresh.parentId, root.id);
      }
      const result = await finish(db, report(head, []));
      assert.equal(result.id, fresh.id);
      assert.equal(result.metadata.verdict, 'APPROVED');
      assert.equal(result.metadata.reviewedSha, head);
      db.clock.advance(1);
      await reviews.endFinished(async () => new Set());
      const recovered = await jobs.get(root.id);
      assert.equal(recovered.autopilot?.status, 'stopped');
      assert.equal(
        recovered.autopilot?.reviewCutoffAt,
        waiting.autopilot?.reviewCutoffAt
      );
      const metrics = await reviews.metrics(null);
      assert.equal(metrics.stuck, 0);
      assert.deepEqual(metrics.items, []);
    });
  }
});

it('files eligible fresh-review minors before merge enrollment', async t => {
  for (const severity of /** @type {const} */ (['medium', 'low'])) {
    await t.test(
      `${severity} stale-write finding in a multi-actor race`,
      async check => {
        await using db = await createTestServices();
        await setup(db, { convergence: 'converge' });
        const { kv } = db.services;
        const fresh = await freshReview(db);
        const item = finding({
          class: 'stale-write',
          reachable: 'multi-actor race',
          severity,
        });
        const run = db.store.run.bind(db.store);
        /** @type {typeof run} */
        const checkEnrollment = async (sql, params) => {
          if (
            sql.startsWith('INSERT INTO kv') &&
            params?.[0] === 'merge.reviews'
          ) {
            const filed = await db.store.get(
              'SELECT 1 FROM review_followups WHERE review_id=? AND fingerprint=?',
              [fresh.id, item.id]
            );
            assert.equal(Boolean(filed), severity === 'medium');
          }
          return run(sql, params);
        };
        check.mock.method(db.store, 'run', checkEnrollment);
        const result = await finish(db, report(head, [item]));
        assert.equal(result.metadata.verdict, 'APPROVED');
        const [key] = await kv.keys('merge.reviews');
        const enrollment = await kv.get('merge.reviews', key);
        assert.equal(enrollment.review, fresh.id);
        const filed = await db.store.all(
          'SELECT review_id, fingerprint, head FROM review_followups'
        );
        assert.deepEqual(
          filed.map(row => ({ ...row })),
          severity === 'medium'
            ? [{ review_id: fresh.id, fingerprint: item.id, head }]
            : []
        );
      }
    );
  }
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
        /failed after 3 lost connections\. Review runner lost its connection/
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

it('finishes the same review after three connection losses without exhausting continuations', async () => {
  await using db = await createTestServices({ queue: { backoffMs: () => 0 } });
  const root = await setup(db, { convergence: 'converge' });
  const { reviews, queue, jobs } = db.services;
  await reviews.tick();
  const [review] = await queue.list();
  for (let i = 0; i < 3; i++) {
    const lease = await queue.lease({ nodeId: 'node' });
    assert.equal(lease?.id, review.id);
    db.clock.advance(300_001);
    await queue.reclaimExpired();
    await reviews.tick();
  }
  const done = await finish(db, report(head, []));
  assert.equal(done.id, review.id);
  await reviews.tick();
  const work = await jobs.get(root.id);
  assert.equal(work.autopilot?.status, 'approved');
  assert.equal(db.eventsOf('job.cancelled').length, 0);
});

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
