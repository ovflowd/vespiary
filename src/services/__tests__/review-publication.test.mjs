/** @import { Job } from '../types.d.ts' */

import assert from 'node:assert/strict';
import { it } from 'node:test';

import { unavailable } from '#core/errors.mjs';
import { uncommittedNotice } from '#executor/unpushed.mjs';
import { by, finding, finish, head, report, setup } from '#test/review.mjs';
import { createTestServices } from '#test/services.mjs';

it('leaves a finished fix without a commit to the owner', async () => {
  await using t = await createTestServices();
  const root = await setup(t, { convergence: 'converge' });
  const { reviews, queue, jobs } = t.services;
  await reviews.tick();
  await finish(t, report(head, [finding()]));
  await reviews.tick();
  const job = await queue.lease({ nodeId: 'node' });
  assert.ok(job);
  const node = /** @type {any} */ ({
    config: { cluster: { nodeName: 'node' } },
  });
  await queue.fail(job.id, job.leaseToken, {
    error: uncommittedNotice(node, 'signing failed', 'refs/vespiary/kept'),
    retryable: false,
  });
  for (const delay of [15000, 30000]) {
    await reviews.tick();
    t.clock.advance(delay);
  }
  await reviews.tick();
  const failed = await jobs.get(job.id);
  assert.equal(failed.state, 'failed');
  const { autopilot } = await jobs.get(root.id);
  assert.equal(autopilot?.status, 'fix failed');
});

it('waits for the saved branch to publish before dispatching its review', async () => {
  await using t = await createTestServices();
  const { projects, queue, reviews, jobs } = t.services;
  const project = await projects.create({
    name: 'publish',
    sourceKind: 'git',
    source: 'https://example.org/org/repo.git',
    defaultBranch: 'main',
    pushBranches: true,
  });
  const root = await queue.enqueue(
    { project: project.id, title: 'publish', prompt: 'edit' },
    by
  );
  const lease = await queue.lease({ nodeId: 'node' });
  assert.ok(lease);
  const branch = `vespiary/${root.id}`;
  await queue.markRunning(lease.id, lease.leaseToken, { branch });
  await queue.complete(lease.id, lease.leaseToken, {
    resultText: 'saved',
    metadata: {
      commit: head,
      commits: 1,
      pushed: false,
      gitError: 'host unavailable',
    },
  });
  await reviews.tick();
  const pending = await queue.list({ state: 'queued' });
  assert.equal(pending.length, 0);
  let attempts = 0;
  /**
   * @param {string} id - Saved work
   * @returns {Promise<Job>}
   */
  const push = async id => {
    attempts += 1;
    const job = await jobs.get(id);
    return jobs.recordPush(
      job,
      attempts === 1 ? 'host still unavailable' : null
    );
  };
  await reviews.recoverPushes('other', push);
  await reviews.recoverPushes(node => node === 'node', push);
  assert.equal(attempts, 1);
  await reviews.recoverPushes('node', push);
  assert.equal(attempts, 1);
  t.clock.advance(15000);
  await reviews.recoverPushes('node', push);
  await reviews.tick();
  const [review] = await queue.list();
  assert.equal(attempts, 2);
  assert.equal(review.baseRef, head);
});

it('waits for a login without giving up or repeating its alert', async () => {
  await using t = await createTestServices();
  const { projects, queue, reviews, jobs } = t.services;
  const project = await projects.create({
    name: 'login',
    sourceKind: 'git',
    source: 'https://example.org/org/repo.git',
    defaultBranch: 'main',
    pushBranches: true,
  });
  const root = await queue.enqueue(
    { project: project.id, title: 'login', prompt: 'edit' },
    by
  );
  const lease = await queue.lease({ nodeId: 'node' });
  assert.ok(lease);
  await queue.markRunning(lease.id, lease.leaseToken, {
    branch: `vespiary/${root.id}`,
  });
  await queue.complete(lease.id, lease.leaseToken, {
    resultText: 'saved',
    metadata: { commit: head, commits: 1, pushed: false, gitError: 'expired' },
  });
  let login = false;
  let attempts = 0;
  /**
   * @param {string} id - Saved work
   * @returns {Promise<Job>}
   */
  const push = async id => {
    attempts += 1;
    const job = await jobs.get(id);
    const recorded = await jobs.recordPush(job, login ? null : 'expired');
    if (!login) {
      throw unavailable('expired');
    }
    return recorded;
  };
  for (let round = 1; round <= 12; round++) {
    await reviews.recoverPushes('node', push);
    await reviews.recoverPushes('node', push);
    assert.equal(attempts, round);
    await reviews.tick();
    const waiting = await jobs.get(root.id);
    assert.equal(waiting.autopilot?.status, 'pending');
    t.clock.advance(5 * 60_000);
  }
  assert.equal(t.eventsOf('alert').length, 1);
  login = true;
  await reviews.recoverPushes('node', push);
  await reviews.tick();
  const [review] = await queue.list();
  assert.equal(review.baseRef, head);
});

for (const [role, status] of /** @type {const} */ ([
  ['standalone', 'pending'],
  ['satellite', 'stuck'],
])) {
  it(`waits for the first push of a node that is busy, but not of a satellite (${role})`, async () => {
    await using t = await createTestServices();
    const { projects, queue, reviews, jobs, nodes } = t.services;
    const project = await projects.create({
      name: 'busy',
      sourceKind: 'git',
      source: 'https://example.org/org/repo.git',
      defaultBranch: 'main',
      pushBranches: true,
    });
    await nodes.register({
      id: 'node',
      name: 'build-west',
      role,
      version: '0',
    });
    const job = await queue.enqueue(
      { project: project.id, title: 'work', prompt: 'edit' },
      by
    );
    const lease = await queue.lease({ nodeId: 'node' });
    assert.ok(lease);
    await queue.markRunning(lease.id, lease.leaseToken, { branch: 'topic' });
    await queue.complete(lease.id, lease.leaseToken, {
      resultText: 'saved',
      metadata: { commit: head, commits: 1, pushed: false },
    });
    // The push of another job hangs meanwhile.
    t.clock.advance(200_000);
    await nodes.heartbeat('node');
    await reviews.tick();
    const waiting = await jobs.get(job.id);
    assert.equal(waiting.autopilot?.status, status);
    t.clock.advance(200_000);
    await reviews.tick();
    const gone = await jobs.get(job.id);
    assert.equal(gone.autopilot?.status, 'stuck');
    assert.match(String(t.eventsOf('alert').at(-1)?.data?.text), /build-west/);
  });
}

it('dispatches fixes and refreshes on the current review root', async t => {
  for (const rerun of [true, false]) {
    for (const refresh of [true, false]) {
      await t.test(`rerun=${rerun} refresh=${refresh}`, async () => {
        await using db = await createTestServices();
        const { queue, reviews, projects } = db.services;
        const project = await projects.create({
          name: 'demo',
          sourceKind: 'git',
          source: 'https://example.org/org/repo.git',
          defaultBranch: 'main',
          pushBranches: true,
          providerOverrides: { review: { convergence: 'converge' } },
        });
        const input = { project: project.id, title: 'edit', prompt: 'edit' };
        const original = await queue.enqueue(input, by);
        await finish(db, 'saved', { commit: head, commits: 1, pushed: true });
        await reviews.tick();
        await finish(db, report(head, []));
        await reviews.tick();
        const root = await (rerun
          ? queue.rerun(original.id, by)
          : queue.enqueue({ ...input, parentId: original.id }, by));
        await finish(db, 'saved', { commit: head, commits: 1, pushed: true });
        await reviews.tick();
        if (refresh) {
          const review = await queue.lease({ nodeId: 'node' });
          assert.ok(review);
          await queue.fail(review.id, review.leaseToken, {
            retryable: false,
            error: 'blocked: stale base (abc)',
          });
        } else {
          await finish(db, report(head, [finding()]));
        }
        await reviews.tick();
        const [fix] = await queue.list({ state: 'queued' });
        assert.equal(fix?.branch, `vespiary/${root.id}`);
        assert.equal(fix.autopilot?.root, root.id);
      });
    }
  }
});

it('protects slow satellite publication across members until the claim expires', async t => {
  for (const expires of [false, true]) {
    await t.test(`expires=${expires}`, async () => {
      await using db = await createTestServices();
      const { queue, reviews, jobs, nodes, projects } = db.services;
      await nodes.register({
        id: 'node',
        name: 'box',
        role: 'satellite',
        version: '1',
      });
      const project = await projects.create({
        name: 'demo',
        sourceKind: 'git',
        source: 'https://example.org/org/repo.git',
        defaultBranch: 'main',
        pushBranches: true,
      });
      const root = await queue.enqueue(
        { project: project.id, title: 'edit', prompt: 'edit' },
        by
      );
      await finish(db, 'saved', { commit: head, commits: 1, pushed: false });
      let calls = 0;
      await reviews.recoverPushes(
        () => true,
        async id => {
          calls++;
          const job = await jobs.get(id);
          db.clock.advance(expires ? 3600000 : 200000);
          await nodes.heartbeat('node');
          await reviews.tick();
          if (!expires) {
            await reviews.recoverPushes(
              () => true,
              async () => {
                calls++;
                return job;
              }
            );
            return jobs.recordPush(job, null);
          }
          return job;
        }
      );
      assert.equal(calls, 1);
      await reviews.tick();
      const current = await jobs.get(root.id);
      assert.equal(current.autopilot?.status, expires ? 'stuck' : 'reviewing');
    });
  }
});
