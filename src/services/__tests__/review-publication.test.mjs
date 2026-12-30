/** @import { Job } from '../types.d.ts' */
/** @import {TestServices} from '#test/types.d.ts' */

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { it } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { unavailable } from '#core/errors.mjs';
import { createLogger } from '#core/logger.mjs';
import { createSecrets } from '#core/secrets.mjs';
import { uncommittedNotice } from '#executor/unpushed.mjs';
import { createServices } from '#services/index.mjs';
import { git } from '#test/executor.mjs';
import {
  by,
  finding,
  finish,
  head,
  publishedReviewSource,
  report,
  setup,
} from '#test/review.mjs';
import { createTestServices, TEST_KEY } from '#test/services.mjs';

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

/** A satellite's job that is saved but not pushed, with the loop waiting.
 * @param {TestServices} t - Services
 * @returns {Promise<Job>} The job */
async function savedOnSatellite(t) {
  const { projects, queue, reviews, nodes } = t.services;
  const project = await projects.create({
    name: 'slow',
    sourceKind: 'git',
    source: 'https://example.org/org/repo.git',
    defaultBranch: 'main',
    pushBranches: true,
  });
  await nodes.register({
    id: 'node',
    name: 'build-west',
    role: 'satellite',
    version: '0',
  });
  const job = await queue.enqueue(
    { project: project.id, title: 'work', prompt: 'edit' },
    by
  );
  const lease = await queue.lease({ nodeId: 'node' });
  assert.ok(lease);
  await queue.markRunning(lease.id, lease.leaseToken, {
    branch: `vespiary/${lease.id}`,
  });
  await queue.complete(lease.id, lease.leaseToken, {
    resultText: 'saved',
    metadata: { commit: head, commits: 1, pushed: false },
  });
  await reviews.tick();
  return job;
}

/** Another daemon of the cluster: the same database, none of this one's memory.
 * @param {TestServices} t - Services
 * @returns {TestServices['services']} Its services */
const otherMember = t =>
  createServices({
    store: Object.create(t.store),
    events: t.events,
    log: createLogger({ level: 'silent' }),
    clock: t.clock,
    secrets: createSecrets(TEST_KEY),
    paths: t.paths,
    nodeId: 'other',
  });

/** Starts a pass of retries whose push ends when the test says so.
 * @param {TestServices['services']} services - The daemon that pushes
 * @returns {Promise<{pass:Promise<void>,end:(pushed:boolean)=>void}>} The pass */
async function hangingPush({ reviews, jobs }) {
  const outcome = Promise.withResolvers();
  const started = Promise.withResolvers();
  const pass = reviews.recoverPushes('node', async id => {
    started.resolve(id);
    const pushed = await outcome.promise;
    if (!pushed) {
      throw new Error('rejected');
    }
    const saved = await jobs.get(id);
    return jobs.recordPush(saved, null);
  });
  await started.promise;
  return { pass, end: outcome.resolve };
}

for (const pusher of /** @type {const} */ (['the leader', 'another member'])) {
  for (const pushed of [true, false]) {
    const outcome = pushed ? 'succeeds' : 'fails';
    it(`waits for a slow retry of ${pusher} that ${outcome}`, async context => {
      await using t = await createTestServices();
      context.mock.timers.enable({ apis: ['setInterval'] });
      const job = await savedOnSatellite(t);
      const { reviews, jobs, queue } = t.services;
      const member = pusher === 'the leader' ? t.services : otherMember(t);
      const retry = await hangingPush(member);
      t.clock.advance(600_000);
      context.mock.timers.tick(15_000);
      await setImmediate();
      await reviews.tick();
      // A node that reconnects elsewhere must not push it a second time.
      let twice = false;
      await otherMember(t).reviews.recoverPushes('node', id => {
        twice = true;
        return jobs.get(id);
      });
      assert.equal(twice, false);
      const during = await jobs.get(job.id);
      assert.equal(during.autopilot?.status, 'pending');
      retry.end(pushed);
      await retry.pass;
      await reviews.tick();
      const after = await jobs.get(job.id);
      assert.equal(after.autopilot?.status, pushed ? 'reviewing' : 'pending');
      const [review] = await queue.list({ state: 'queued' });
      assert.equal(review?.kind, pushed ? 'review' : undefined);
    });
  }
}

it('gives up on a retry whose daemon stopped', async context => {
  await using t = await createTestServices();
  context.mock.timers.enable({ apis: ['setInterval'] });
  const job = await savedOnSatellite(t);
  const retry = await hangingPush(otherMember(t));
  // Its mark is never renewed again, as after a killed process.
  t.clock.advance(600_000);
  await t.services.reviews.tick();
  const after = await t.services.jobs.get(job.id);
  assert.equal(after.autopilot?.status, 'stuck');
  retry.end(false);
  await retry.pass;
});

it('allows store writes during the conflict probe and checks the work again', async () => {
  await using t = await createTestServices();
  const { projects, reviews, queue } = t.services;
  const targetCommit = 'c'.repeat(40);
  const original = JSON.stringify({
    commit: head,
    targetCommit,
    targetConflicts: ['file'],
  });
  const changed = JSON.stringify({
    commit: head,
    targetCommit: 'd'.repeat(40),
    targetConflicts: ['file'],
  });
  const server = createServer(async (_request, reply) => {
    // The host can only answer after a separate store transaction completes.
    try {
      await t.store.tx(async db => {
        await db.run('UPDATE jobs SET metadata=? WHERE id=?', [
          changed,
          root.id,
        ]);
      });
      reply.setHeader('content-type', 'text/plain');
      reply.end(`${targetCommit}\trefs/heads/main\n`);
    } catch {
      reply.destroy();
    }
  });
  await using listener = server.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const address = listener.address();
  assert.ok(address && typeof address !== 'string');
  const project = await projects.create({
    name: 'probe',
    sourceKind: 'git',
    source: `http://127.0.0.1:${address.port}/repo.git`,
    defaultBranch: 'main',
    providerOverrides: { review: { enabled: true, autoFix: true } },
  });
  const root = await queue.enqueue(
    { project: project.id, title: 'work', prompt: 'edit' },
    by
  );
  await finish(t, 'done', { commit: head, pushed: true });
  await t.store.run("UPDATE jobs SET base_ref='main', metadata=? WHERE id=?", [
    original,
    root.id,
  ]);

  await reviews.tick();
  const skipped = await queue.list({ state: 'queued' });
  assert.equal(
    skipped.length,
    0,
    'the probe no longer matches the locked work'
  );
  await reviews.tick();
  const [review] = await queue.list({ state: 'queued' });
  assert.equal(review?.kind, 'review');
});

for (const [evidence, current] of /** @type {const} */ ([
  ['recorded checkout', true],
  ['qualified original ref', true],
  ['recorded checkout', false],
])) {
  it(`probes the immediate stack base (evidence ${evidence}, conflict tip current ${current})`, async () => {
    await using t = await createTestServices();
    const { projects, reviews, queue } = t.services;
    const {
      repo,
      source,
      commit: targetCommit,
    } = await publishedReviewSource(t);
    const project = await projects.create({
      name: 'stack',
      sourceKind: 'git',
      source,
      defaultBranch: 'main',
      pushBranches: true,
      providerOverrides: { review: { enabled: false, autoFix: true } },
    });
    const input = { project: project.id, title: 'work', prompt: 'edit' };
    const lower = await queue.enqueue(input, by);
    const lowerBranch = `vespiary/${lower.id}`;
    const baseCommit = git(repo, ['rev-parse', 'main']);
    git(repo, ['branch', lowerBranch, baseCommit]);
    await finish(t, 'done', {
      commit: baseCommit,
      checkedOutBase: 'main',
      pushed: true,
    });
    await projects.update(project.id, {
      providerOverrides: { review: { enabled: true, autoFix: true } },
    });
    const recorded = evidence === 'recorded checkout';
    const upper = await queue.enqueue(
      {
        ...input,
        baseRef: recorded ? lowerBranch : `refs/heads/${lowerBranch}`,
      },
      by
    );
    git(repo, ['branch', '-f', lowerBranch, targetCommit]);
    await finish(t, 'done', {
      commit: head,
      baseCommit,
      ...(recorded && { checkedOutBase: lowerBranch }),
      pushed: true,
      targetCommit,
      targetConflicts: ['file'],
    });
    if (!current) {
      git(repo, ['switch', '--quiet', lowerBranch]);
      git(repo, [
        'commit',
        '--quiet',
        '--allow-empty',
        '-m',
        'Advance stack base',
      ]);
    }

    await reviews.tick();
    const [child] = await queue.list({ state: 'queued' });
    assert.equal(child?.parentId, upper.id);
    assert.equal(child?.mode, current ? 'rw' : 'ro');
    assert.match(child.title, current ? /^Refresh base for / : /^Review /);
  });
}
