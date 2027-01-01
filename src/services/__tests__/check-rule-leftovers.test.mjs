/** Development builds of 0.3.0 could prove check rules. What they left must
 * neither run nor show up. */
import assert from 'node:assert/strict';
import { it } from 'node:test';

import { fromJson } from '#store/columns.mjs';
import { createProject, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { runAgain } from '../queue/rerun.mjs';

/** @import { TestServices } from '../../__tests__/fixtures/types.js' */

const checks = [['npm', 'test']];
const ruleProof = { digest: 'a'.repeat(64), probes: 6, done: ['a.mjs:1'] };

/**
 * @param {TestServices} t - Services with the project `demo`
 * @param {string} title - Job
 * @param {Record<string, unknown>} metadata - What a development build stored with it
 * @returns {Promise<string>} The queued job
 */
const enqueue = async ({ services }, title, metadata) => {
  const job = await services.queue.enqueue(
    { project: 'demo', title, prompt: 'x', mode: 'ro', metadata },
    { by: 'merge-queue' }
  );
  return job.id;
};

for (const driver of DRIVERS) {
  it(`ends a waiting proof instead of running it (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    await createProject(t.services, 'demo');
    const { queue, jobs } = t.services;
    const proof = await enqueue(t, 'Prove check rule web', {
      checks,
      ruleProof,
    });
    const check = await enqueue(t, 'Check main', { checks });
    const leased = await queue.lease({ nodeId: 'n1' });
    assert.equal(leased?.id, check);
    const ended = await jobs.get(proof);
    assert.equal(ended.state, 'cancelled');
    assert.equal(ended.error, 'Vespiary no longer proves check rules');

    const actor = { by: 'admin' };
    for (const again of [
      () => queue.retry(proof, actor),
      () => queue.resume(proof, actor),
      () => queue.rerun(proof, actor),
      () =>
        runAgain(t.services, proof, { actor }, () =>
          assert.fail('Queued a job')
        ),
    ]) {
      await assert.rejects(again(), /cannot run again/);
    }
  });
}

it('takes the end of a running proof without its findings', async () => {
  await using t = await createTestServices();
  await createProject(t.services, 'demo');
  const { queue, jobs } = t.services;
  const id = await enqueue(t, 'Check main', { checks });
  const leased = await queue.lease({ nodeId: 'n1' });
  assert.ok(leased);
  // Leased by a development build before the update.
  await t.store.run('UPDATE jobs SET metadata = ? WHERE id = ?', [
    JSON.stringify({ checks, ruleProof, shadowBase: 'main' }),
    id,
  ]);
  await queue.complete(id, leased.leaseToken, {
    metadata: { proofResult: { state: 'passed' }, commits: 0 },
  });
  const row = await t.store.get('SELECT metadata FROM jobs WHERE id = ?', [id]);
  assert.doesNotMatch(String(row?.metadata), /proofResult/);
  const done = await jobs.get(id);
  assert.equal(done.state, 'succeeded');
  assert.equal(done.metadata.shadowBase, undefined);
  assert.equal(done.metadata.ruleProof, true);
});

it('hides what finished jobs recorded about check rules', async () => {
  await using t = await createTestServices();
  await createProject(t.services, 'demo');
  const id = await enqueue(t, 'Check main', { checks });
  await t.store.run('UPDATE jobs SET metadata = ? WHERE id = ?', [
    JSON.stringify({ checks, checkShadow: { misses: [] }, proofResult: {} }),
    id,
  ]);
  const { metadata } = await t.services.jobs.get(id);
  assert.deepEqual(metadata, { checks });
});

it('hides a stored check selection and drops it at the next edit', async () => {
  await using t = await createTestServices();
  const { id } = await createProject(t.services, 'demo');
  const { projects } = t.services;
  const own = { codex: 'project-model' };
  const checkSelection = { checks: [{ name: 'unit', command: checks[0] }] };
  await t.store.run('UPDATE projects SET provider_overrides = ? WHERE id = ?', [
    JSON.stringify({ ...own, checkSelection }),
    id,
  ]);
  const invalid = await projects.invalidSettings();
  assert.deepEqual(invalid, []);
  for (const includeLegacyCi of [false, true]) {
    const [listed] = await projects.list({ includeLegacyCi });
    assert.deepEqual(listed.providerOverrides, own);
  }
  await projects.update(id, { providerOverrides: own });
  const row = await t.store.get(
    'SELECT provider_overrides FROM projects WHERE id = ?',
    [id]
  );
  assert.deepEqual(JSON.parse(String(row?.provider_overrides)), own);
});

for (const driver of DRIVERS) {
  it(`never stores a new check selection (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { projects } = t.services;
    const own = { codex: 'project-model' };
    const stored = async () => {
      const row = await t.store.get('SELECT provider_overrides FROM projects');
      return fromJson(row?.provider_overrides, null);
    };
    const { id } = await projects.create({
      name: 'demo',
      sourceKind: 'path',
      source: '/srv/demo',
      providerOverrides: { ...own, checkSelection: { checks: [] } },
    });
    const created = await stored();
    assert.deepEqual(created, own);
    await projects.update(id, {
      providerOverrides: { ...own, checkSelection: { any: 'thing' } },
    });
    const updated = await stored();
    assert.deepEqual(updated, own);
  });
}
