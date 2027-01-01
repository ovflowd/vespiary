/** @import { Job, Project } from '../types.d.ts' */

import assert from 'node:assert/strict';
import { it } from 'node:test';

import { by, finding, head, next, report } from '#test/review.mjs';
import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { nextNode } from '../queue/job-node.mjs';

/** @import {TestServices} from '#test/types.d.ts' */
/** @import { LeasedJob } from '../types.d.ts' */
/** @import { RunResult } from '#store/types.d.ts' */

const claude = 'Claude Code';

/** A leader that is signed in to every provider, and a satellite where only
 * Codex is.
 * @param {TestServices} t - Services
 * @param {boolean} [pushBranches] - Whether finished work is published
 * @returns {Promise<Project>}
 */
async function cluster(t, pushBranches = true) {
  const { nodes, projects, settings } = t.services;
  await settings.update('swarm', { provider: 'codex' });
  await nodes.register({
    id: 'leader',
    name: 'office',
    role: 'member',
    version: '1',
  });
  await nodes.register({
    id: 'sat',
    name: 'build-1',
    role: 'satellite',
    version: '1',
  });
  const project = await projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: 'https://example.org/org/repo.git',
    defaultBranch: 'main',
    pushBranches,
    providerOverrides: {
      review: { convergence: 'converge', reviewer: { provider: 'claude' } },
    },
  });
  return project;
}

/** @param {TestServices} t - Services
 * @param {'leader'|'sat'} nodeId - Node asking for work
 * @param {Record<string,string>} [more] - What else it cannot run
 * @returns {Promise<LeasedJob | null>} */
const ask = (t, nodeId, more = {}) =>
  t.services.queue.lease({
    nodeId,
    unavailable: {
      ...(nodeId === 'sat' && { claude: 'is signed out' }),
      ...more,
    },
  });

/** Codex could review on the satellite too, until it loses that sign-in.
 * @param {TestServices} t - Services */
const loseCodex = async t => {
  const leased = await ask(t, 'sat', { codex: 'is signed out' });
  assert.equal(leased, null);
};

/** @param {TestServices} t - Services
 * @param {string} commit - Finished work
 * @param {boolean} pushed - Whether its branch is on the Git host
 * @returns {Promise<LeasedJob>} */
async function work(t, commit, pushed) {
  const job = await ask(t, 'sat');
  assert.ok(job);
  await t.services.queue.markRunning(job.id, job.leaseToken, {
    branch: job.branch ?? `vespiary/${job.id}`,
  });
  await t.services.queue.complete(job.id, job.leaseToken, {
    resultText: 'done',
    metadata: { commit, baseCommit: commit, commits: 1, pushed },
  });
  await t.services.reviews.tick();
  return job;
}

/** @param {TestServices} t - Services
 * @returns {ReturnType<TestServices['services']['queue']['holds']>} */
async function held(t) {
  const nodes = await t.services.nodes.list();
  return t.services.queue.holds(nodes);
}

/** @param {TestServices} t - Services
 * @param {string} project - Project id
 * @param {Record<string,unknown>} [input] - Job options
 * @returns {Promise<Job>}
 */
const enqueue = (t, project, input = {}) =>
  t.services.queue.enqueue(
    { project, title: 'Work', prompt: 'Edit', ...input },
    by
  );

/** Put a finished commit on the Git host.
 * @param {TestServices} t - Services
 * @param {string} id - Its job
 * @returns {Promise<RunResult>} */
const publish = (t, id) =>
  t.store.run('UPDATE jobs SET metadata=? WHERE id=?', [
    JSON.stringify({ commit: head, commits: 1, pushed: true }),
    id,
  ]);

for (const driver of DRIVERS) {
  it(`reviews pushed work where the reviewer is signed in, although its base moved on a satellite (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { queue, reviews } = t.services;
    const project = await cluster(t);
    await enqueue(t, project.id);
    const first = await ask(t, 'sat');
    assert.ok(first);
    const again = await queue.fail(first.id, first.leaseToken, {
      error: 'base moved',
      retryable: true,
      baseMoved: true,
    });
    assert.equal(again.nodeAffinity, 'sat', 'it keeps the saved edits');
    const elsewhere = await ask(t, 'leader');
    assert.equal(elsewhere, null);
    await work(t, head, true);

    const none = await ask(t, 'sat');
    assert.equal(none, null);
    const waiting = await held(t);
    assert.deepEqual(waiting, { total: 0, reasons: {} });
    const review = await ask(t, 'leader');
    assert.equal(review?.kind, 'review');
    await queue.complete(review.id, review.leaseToken, {
      resultText: report(head, [finding()]),
      metadata: { baseCommit: head, reviewFiles: ['src/feature.mjs'] },
    });
    await reviews.tick();
    const [fix] = await queue.list({ state: 'queued' });
    assert.equal(fix.nodeAffinity, null);
  });

  it(`frees a queued review once its commit is on the Git host, also after a resume (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { queue, jobs } = t.services;
    const project = await cluster(t, false);
    await enqueue(t, project.id);
    const done = await work(t, head, false);
    const [review] = await queue.list({ state: 'queued' });
    assert.equal(review.kind, 'review');
    assert.equal(
      review.nodeAffinity,
      'sat',
      'only the satellite has the commit'
    );
    const early = await ask(t, 'leader');
    assert.equal(early, null);
    await loseCodex(t);
    const waiting = await held(t);
    assert.deepEqual(waiting, {
      total: 1,
      reasons: { [`${claude} is signed out on build-1`]: 1 },
      waiting: [
        {
          id: review.id,
          title: review.title,
          provider: 'claude',
          node: { id: 'sat', name: 'build-1' },
          signedOut: true,
          bound: true,
          movable: false,
        },
      ],
    });
    await assert.rejects(queue.setNode(review.id, null, by), {
      code: 'E_CONFLICT',
      message: /only on build-1/,
    });

    await queue.cancel(review.id, by);
    await queue.resume(review.id, by);
    await publish(t, done.id);
    const leased = await ask(t, 'leader');
    assert.equal(leased?.id, review.id);
    const saved = await jobs.get(review.id);
    assert.equal(saved.nodeAffinity, null);
  });

  it(`shows no hold while the satellite with the commit can review on another provider (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const project = await cluster(t, false);
    await enqueue(t, project.id);
    await work(t, head, false);
    const waiting = await held(t);
    assert.deepEqual(waiting, { total: 0, reasons: {} });
    const review = await ask(t, 'sat');
    assert.equal(review?.provider, 'codex');
  });

  it(`keeps the node somebody asked for until they let it go (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { queue } = t.services;
    const project = await cluster(t);
    await enqueue(t, project.id, { nodeAffinity: 'sat' });
    await work(t, next, true);
    const [review] = await queue.list({ state: 'queued' });
    assert.equal(review.nodeAffinity, 'sat');
    const refused = await ask(t, 'leader');
    assert.equal(refused, null);
    await loseCodex(t);
    const { waiting } = await held(t);
    assert.deepEqual(
      waiting?.map(({ bound, movable }) => ({ bound, movable })),
      [{ bound: false, movable: true }]
    );

    const freed = await queue.setNode(review.id, null, by);
    assert.equal(freed.nodeAffinity, null);
    const leased = await ask(t, 'leader');
    assert.equal(leased?.id, review.id);
  });

  it(`names a node that is offline or drains, and only where another could run the job (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { queue, nodes } = t.services;
    const project = await cluster(t);
    const pinned = await enqueue(t, project.id, { nodeAffinity: 'sat' });
    await nodes.setDraining('sat', true, by);
    const drains = await held(t);
    assert.deepEqual(drains.reasons, { 'build-1 is draining': 1 });
    assert.equal(drains.waiting?.[0].id, pinned.id);

    t.clock.advance(3_600_000);
    await nodes.heartbeat('leader');
    const offline = await held(t);
    assert.deepEqual(offline.reasons, { 'build-1 is offline': 1 });
    assert.equal(offline.waiting?.[0].movable, true);
    await nodes.heartbeat('sat');
    await nodes.setCapabilities(
      'sat',
      { enable: ['files'], disable: ['agents'] },
      by
    );
    const idle = await held(t);
    assert.deepEqual(idle.reasons, { 'build-1 runs no jobs': 1 });
    await assert.rejects(queue.setNode(pinned.id, 'nowhere', by), {
      code: 'E_NOT_FOUND',
    });
    const moved = await queue.setNode(pinned.id, 'leader', by);
    assert.equal(moved.nodeAffinity, 'leader');
    const free = await held(t);
    assert.equal(free.total, 0);
  });

  it(`keeps the node somebody chose for one review (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { queue } = t.services;
    const project = await cluster(t);
    await enqueue(t, project.id);
    await work(t, head, true);
    const [free] = await queue.list({ state: 'queued' });
    assert.equal(free.nodeAffinity, null);
    await queue.setNode(free.id, 'sat', by);
    const refused = await ask(t, 'leader');
    assert.equal(refused, null);
    const kept = await t.services.jobs.get(free.id);
    assert.equal(kept.nodeAffinity, 'sat');
    await queue.cancel(free.id, by);
    const copy = await queue.rerun(free.id, by);
    assert.equal(copy.nodeAffinity, 'sat');
    await queue.cancel(copy.id, by);

    await enqueue(t, project.id, { nodeAffinity: 'sat' });
    await work(t, next, true);
    const [review] = await queue.list({ state: 'queued' });
    assert.equal(review.nodeAffinity, 'sat');
    await queue.setNode(review.id, 'leader', by);
    const leased = await ask(t, 'leader');
    assert.equal(leased?.id, review.id);
  });

  it(`takes a repeated choice of the same node for a wish (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { queue } = t.services;
    const project = await cluster(t, false);
    await enqueue(t, project.id);
    const done = await work(t, head, false);
    const [review] = await queue.list({ state: 'queued' });
    await queue.setNode(review.id, 'sat', by);
    await publish(t, done.id);
    const refused = await ask(t, 'leader');
    assert.equal(refused, null);
  });

  it(`leaves the model of a node behind when its job moves (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { queue, settings } = t.services;
    const project = await cluster(t, false);
    await settings.update('swarm', {
      model: 'gpt-main',
      nodeModels: [
        { nodeId: 'sat', provider: 'codex', model: 'gpt-on-sat' },
        { nodeId: 'sat', provider: 'claude', model: 'opus-on-sat' },
      ],
    });
    const free = await enqueue(t, project.id);
    const same = await queue.setNode(free.id, null, by);
    assert.deepEqual([same.nodeAffinity, same.model], [null, 'gpt-main']);
    await queue.cancel(free.id, by);
    const pinned = await enqueue(t, project.id, { nodeAffinity: 'sat' });
    assert.equal(pinned.model, 'gpt-on-sat');
    const freed = await queue.setNode(pinned.id, null, by);
    assert.equal(freed.model, 'gpt-main');
    const back = await queue.setNode(pinned.id, 'sat', by);
    assert.equal(back.model, 'gpt-on-sat');
    await queue.setNode(pinned.id, 'leader', by);
    const leased = await ask(t, 'leader');
    assert.equal(leased?.model, 'gpt-main');

    const chosen = await enqueue(t, project.id, {
      nodeAffinity: 'sat',
      model: 'gpt-chosen',
      effort: 'low',
    });
    const moved = await queue.setNode(chosen.id, null, by);
    assert.deepEqual([moved.model, moved.effort], ['gpt-chosen', 'low']);
    const done = await work(t, head, false);
    assert.equal(done.model, 'gpt-chosen');

    const [review] = await queue.list({ state: 'queued' });
    assert.equal(review.model, 'opus-on-sat');
    await publish(t, done.id);
    const elsewhere = await ask(t, 'leader');
    assert.equal(elsewhere?.id, review.id);
    assert.equal(elsewhere.model, null);
  });

  it(`reruns a freed review without the model of its old node (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { queue, settings } = t.services;
    const project = await cluster(t, false);
    await settings.update('swarm', {
      nodeModels: [{ nodeId: 'sat', provider: 'claude', model: 'opus-on-sat' }],
    });
    await enqueue(t, project.id);
    const done = await work(t, head, false);
    const [review] = await queue.list({ state: 'queued' });
    await queue.cancel(review.id, by);
    await publish(t, done.id);
    const copy = await queue.rerun(review.id, by);
    assert.equal(copy.nodeAffinity, null);
    assert.equal(copy.model, null);
  });

  it(`offers no other node when only this one has a model (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const project = await cluster(t);
    const provider = 'ollama';
    await t.services.settings.update('swarm', {
      nodeModels: [{ nodeId: 'sat', provider, model: 'qwen:8b' }],
    });
    await enqueue(t, project.id, { provider, nodeAffinity: 'sat' });
    await ask(t, 'leader');
    await t.services.nodes.setDraining('sat', true, by);
    const { waiting } = await held(t);
    assert.equal(waiting?.[0].movable, false);
  });
}

for (const driver of DRIVERS) {
  it(`rejects custom output even with automatic pushing disabled on a cluster (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const project = await cluster(t, false);
    await assert.rejects(
      enqueue(t, project.id, { branch: 'mine' }),
      /non-job branch/
    );
  });
  it(`rejects an unpublishable output branch before leasing (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const project = await cluster(t);
    await assert.rejects(
      enqueue(t, project.id, { branch: 'mine' }),
      /non-job branch/
    );
  });

  for (const kind of ['agent', 'review']) {
    it(`keeps manual ${kind} work with its commit after connection loss (${driver})`, async () => {
      await using t = await createTestServices({ driver });
      const { queue } = t.services;
      const project = await cluster(t, false);
      await t.services.projects.update(project.id, {
        providerOverrides: { review: { enabled: false } },
      });
      const root = await enqueue(t, project.id);
      const lease = await ask(t, 'sat');
      assert.ok(lease);
      await queue.complete(root.id, lease.leaseToken, {
        resultText: 'done',
        metadata: { commit: head, commits: 1, pushed: false },
      });
      await t.services.settings.update('swarm', {
        model: 'gpt-main',
        nodeModels: [{ nodeId: 'sat', provider: 'codex', model: 'gpt-sat' }],
      });
      const child = await enqueue(t, project.id, {
        kind,
        branch: null,
        parentId: root.id,
        provider: 'codex',
      });
      assert.equal(child.nodeAffinity, 'sat');
      const first = await ask(t, 'leader');
      assert.equal(first, null);
      const sat = await ask(t, 'sat');
      assert.equal(sat?.id, child.id);
      assert.equal(sat.model, 'gpt-sat');
      t.clock.advance(301_000);
      await queue.reclaimExpired();
      const lost = await t.services.jobs.get(child.id);
      assert.equal(lost.error, 'build-1 lost its connection');
      assert.equal(lost.nodeAffinity, 'sat');
      t.clock.advance(300000);
      const retry = await ask(t, 'leader');
      assert.equal(retry, null);
      await publish(t, root.id);
      const leader = await ask(t, 'leader');
      assert.equal(leader?.id, child.id);
      assert.equal(leader.model, 'gpt-main');
    });
  }
}

it('keeps an unpinned continuation queued before the upgrade off other nodes', async () => {
  await using t = await createTestServices();
  const project = await cluster(t, false);
  await t.services.projects.update(project.id, {
    providerOverrides: { review: { enabled: false } },
  });
  await enqueue(t, project.id);
  const root = await work(t, head, false);
  const child = await enqueue(t, project.id, {
    baseRef: `vespiary/${root.id}`,
  });
  assert.equal(child.metadata.fixCommit, head);
  await t.store.run(
    'UPDATE jobs SET node_affinity=NULL,metadata=? WHERE id=?',
    [
      JSON.stringify({
        fixCommit: head,
        fixOf: root.id,
        fixBranch: `vespiary/${root.id}`,
      }),
      child.id,
    ]
  );
  const wrong = await ask(t, 'leader');
  assert.equal(wrong, null);
  const right = await ask(t, 'sat');
  assert.equal(right?.id, child.id);
});

/** @param {TestServices} t - Services
 * @param {string} commit - Where it started and ended
 * @param {number} commits - How many it added
 * @returns {Promise<LeasedJob>} A job that the satellite finished */
async function finishOnSatellite(t, commit, commits) {
  const job = await ask(t, 'sat');
  assert.ok(job);
  await t.services.queue.markRunning(job.id, job.leaseToken, {
    branch: job.branch ?? `vespiary/${job.id}`,
  });
  await t.services.queue.complete(job.id, job.leaseToken, {
    resultText: 'done',
    metadata: { commit, baseCommit: commit, commits, pushed: false },
  });
  return job;
}

/** A satellite's commit, continued there by jobs that change nothing.
 * @param {TestServices} t - Services
 * @param {number} unchanged - How many of them, one after another
 * @returns {Promise<{project:string,made:string,last:string}>} The job that made
 * the commit and the last one */
async function unchangedOnCommit(t, unchanged) {
  const project = await cluster(t, false);
  await t.services.projects.update(project.id, {
    providerOverrides: { review: { enabled: false } },
  });
  await enqueue(t, project.id);
  const made = await finishOnSatellite(t, head, 1);
  let last = made.id;
  for (let index = 0; index < unchanged; index++) {
    await enqueue(t, project.id, { parentId: last });
    const job = await finishOnSatellite(t, head, 0);
    last = job.id;
  }
  return { project: project.id, made: made.id, last };
}

for (const driver of DRIVERS) {
  for (const kind of ['agent', 'review']) {
    it(`keeps ${kind} work that follows unchanged jobs with the commit (${driver})`, async () => {
      await using t = await createTestServices({ driver });
      const { queue, jobs } = t.services;
      const { project, made, last } = await unchangedOnCommit(t, 2);
      const previous = await jobs.get(last);
      // What the review loop would choose for its next job.
      const node = await nextNode(t, previous, previous);
      assert.equal(node, 'sat');
      const child = await enqueue(t, project, { kind, parentId: last });
      assert.equal(child.nodeAffinity, 'sat');
      const early = await ask(t, 'leader');
      assert.equal(early, null);
      await assert.rejects(queue.setNode(child.id, null, by), {
        message: /only on build-1/,
      });
      const copy = await queue.rerun(last, by);
      assert.equal(copy.nodeAffinity, 'sat');
      await queue.cancel(copy.id, by);
      // Queued before the upgrade, with no pin of its own.
      await t.store.run('UPDATE jobs SET node_affinity=NULL WHERE id=?', [
        child.id,
      ]);
      const unpinned = await ask(t, 'leader');
      assert.equal(unpinned, null);
      await t.store.run("UPDATE jobs SET node_affinity='sat' WHERE id=?", [
        child.id,
      ]);

      await publish(t, made);
      const leased = await ask(t, 'leader');
      assert.equal(leased?.id, child.id);
      const saved = await jobs.get(child.id);
      assert.equal(saved.nodeAffinity, null);
    });
  }

  it(`keeps the review of an unchanged job with the commit (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { queue, reviews, projects } = t.services;
    const { project, last } = await unchangedOnCommit(t, 0);
    await projects.update(project, {
      providerOverrides: { review: { convergence: 'converge' } },
    });
    await enqueue(t, project, { parentId: last });
    await finishOnSatellite(t, head, 0);
    await reviews.tick();
    const [review] = await queue.list({ state: 'queued' });
    assert.equal(review?.kind, 'review');
    assert.equal(review.nodeAffinity, 'sat');
  });

  it(`waits on a chosen node for a commit the host has (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { queue, reviews, projects } = t.services;
    const project = await cluster(t, false);
    await projects.update(project.id, {
      providerOverrides: { review: { convergence: 'converge' } },
    });
    await enqueue(t, project.id, { nodeAffinity: 'sat' });
    await finishOnSatellite(t, next, 0);
    await reviews.tick();
    // The node is away for longer than saved work is waited for.
    t.clock.advance(600_000);
    await reviews.tick();
    const [review] = await queue.list({ state: 'queued' });
    assert.equal(review?.kind, 'review');
  });

  it(`pins nothing to a node for work that changed nothing (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { queue } = t.services;
    // Another commit is only on the satellite.
    const { project } = await unchangedOnCommit(t, 0);
    // An older commit of the host, chosen by its id.
    await enqueue(t, project, { baseRef: next, nodeAffinity: 'sat' });
    const root = await finishOnSatellite(t, next, 0);
    for (const input of [{ kind: 'review' }, {}]) {
      const child = await enqueue(t, project, { parentId: root.id, ...input });
      assert.equal(child.nodeAffinity, null);
      assert.equal(child.metadata.keptForCommit, undefined);
      await queue.setNode(child.id, 'sat', by);
      await queue.setNode(child.id, null, by);
      const elsewhere = await ask(t, 'leader');
      assert.equal(elsewhere?.id, child.id);
      await queue.cancel(child.id, { by: 'test' });
    }
  });
}
