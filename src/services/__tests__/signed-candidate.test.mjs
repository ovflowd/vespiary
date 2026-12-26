/** @import { Job } from '../types.d.ts' */

import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

const candidate = {
  deterministic: true,
  requireSignature: true,
  mergeHead: 'a'.repeat(40),
};

/**
 * @param {Awaited<ReturnType<typeof createTestServices>>} t - Services
 * @returns {Promise<(title: string, by: string, extra?: object) =>
 * Promise<Job>>}
 */
const setup = async t => {
  await t.services.projects.create({
    name: 'web',
    sourceKind: 'git',
    source: 'https://example.test/acme/web.git',
  });
  /** @param {string} title - Job
   * @param {string} by - Who queues it
   * @param {object} [extra] - Node and metadata
   * @returns {Promise<Job>}
   */
  const enqueue = (title, by, extra = {}) =>
    t.services.queue.enqueue(
      { project: 'web', title, prompt: 'p', mode: 'rw', ...extra },
      { by }
    );
  return enqueue;
};

it('gives a node that takes no jobs the merge queue candidates only it may sign, one at a time', async () => {
  await using t = await createTestServices();
  const { queue, nodes } = t.services;
  const enqueue = await setup(t);
  const pinned = { nodeAffinity: 'primary', metadata: candidate };
  await enqueue('ordinary', 'test');
  await enqueue('pinned by somebody', 'test', pinned);
  await enqueue('unpinned candidate', 'merge-queue', { metadata: candidate });
  await enqueue('agent work of the queue', 'merge-queue', {
    nodeAffinity: 'primary',
    metadata: { mergeHead: candidate.mergeHead, repairFrom: 'b'.repeat(40) },
  });
  await enqueue('unsigned candidate', 'merge-queue', {
    nodeAffinity: 'primary',
    metadata: { ...candidate, requireSignature: false },
  });
  await enqueue('runs commands of the repository', 'merge-queue', {
    nodeAffinity: 'primary',
    metadata: { ...candidate, generateFrom: 'b'.repeat(40) },
  });
  const none = await queue.lease({ nodeId: 'primary', capacity: 0 });
  assert.equal(none, null, 'nothing else passes a job limit of 0');
  await enqueue('first', 'merge-queue', pinned);
  await enqueue('second', 'merge-queue', pinned);
  const other = await queue.lease({ nodeId: 'satellite', capacity: 0 });
  assert.equal(other, null, 'another node gets none of them');
  const first = await queue.lease({ nodeId: 'primary', capacity: 0 });
  assert.equal(first?.title, 'first');
  assert.equal(first?.leaseNode, 'primary');
  const waiting = await queue.lease({ nodeId: 'primary', capacity: 0 });
  assert.equal(waiting, null, 'one at a time');
  await queue.complete(String(first?.id), String(first?.leaseToken), {
    resultSummary: 'INTEGRATED',
    metadata: {},
  });
  await nodes.register({
    id: 'primary',
    name: 'primary',
    role: 'standalone',
    version: '1',
    capabilities: ['files'],
  });
  await nodes.setDraining('primary', true, { by: 'test' });
  const second = await queue.lease({ nodeId: 'primary' });
  assert.equal(second?.title, 'second', 'also while it drains');
});

it('gives a node at its job limit nothing else when it asks for those candidates', async () => {
  await using t = await createTestServices();
  const { queue } = t.services;
  const enqueue = await setup(t);
  await enqueue('ordinary', 'test');
  const none = await queue.lease({ nodeId: 'primary', signedOnly: true });
  assert.equal(none, null);
  await enqueue('candidate', 'merge-queue', {
    nodeAffinity: 'primary',
    metadata: candidate,
  });
  const leased = await queue.lease({ nodeId: 'primary', signedOnly: true });
  assert.equal(leased?.title, 'candidate');
  const ordinary = await queue.lease({ nodeId: 'primary' });
  assert.equal(ordinary?.title, 'ordinary');
});

it('gives a node that cannot run Git hooks no candidate of a project that has them', async () => {
  await using t = await createTestServices();
  const { queue, projects } = t.services;
  const enqueue = await setup(t);
  await projects.update('web', {
    pushBranches: true,
    providerOverrides: {
      gitPolicy: { prePush: [{ command: ['npm', 'run', 'lint'] }] },
    },
  });
  await enqueue('candidate', 'merge-queue', {
    nodeAffinity: 'primary',
    metadata: candidate,
  });
  const ask = { nodeId: 'primary', signedOnly: true };
  const none = await queue.lease({ ...ask, noGitHooks: true });
  assert.equal(none, null);
  const leased = await queue.lease(ask);
  assert.equal(leased?.title, 'candidate');
});

it('starts none on a node while an update of it is under way', async () => {
  await using t = await createTestServices();
  const { queue, nodes, kv } = t.services;
  const enqueue = await setup(t);
  await nodes.register({
    id: 'primary',
    name: 'primary',
    role: 'standalone',
    version: '1',
  });
  await nodes.setDraining('primary', true, { by: 'updates' });
  const pinned = { nodeAffinity: 'primary', metadata: candidate };
  const job = await enqueue('candidate', 'merge-queue', pinned);
  /**
   * @param {string} state - Where the update of the node is
   * @returns {Promise<void>}
   */
  const rollout = state =>
    kv.set('updates', 'rollout', { nodes: [{ id: 'primary', state }] });
  for (const state of ['draining', 'installing', 'checking']) {
    await rollout(state);
    const held = await queue.leasedBy('primary');
    assert.deepEqual(held, [], 'the update sees a node without jobs');
    const none = await queue.lease({ nodeId: 'primary' });
    assert.equal(none, null, state);
  }
  await rollout('done');
  await kv.set('updates', 'request:primary', { nodeId: 'primary' });
  const waiting = await queue.lease({ nodeId: 'primary' });
  assert.equal(waiting, null, 'an update the node was asked for');
  await kv.delete('updates', 'request:primary');
  const leased = await queue.lease({ nodeId: 'primary' });
  assert.equal(leased?.id, job.id, 'a node that only drains takes it');
});
