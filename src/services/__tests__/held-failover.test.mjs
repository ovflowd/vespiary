import assert from 'node:assert/strict';
import { it } from 'node:test';

import { finding, finish, head, report, setup } from '#test/review.mjs';
import { createProject, createTestServices } from '#test/services.mjs';

/** @import {TestServices} from '#test/types.d.ts' */

const claudeOut = { claude: 'is signed out' };
const noClaude = { claude: 'is unavailable' };

/** @param {TestServices} t - Test store
 * @param {string} id - Node
 * @param {Record<string,string>} unavailable - What it cannot run */
async function node(t, id, unavailable) {
  await t.services.nodes.register({
    id,
    name: id,
    role: id === 'node' ? 'standalone' : 'member',
    version: '1',
    platform: 'linux',
  });
  await t.services.queue.lease({ nodeId: id, unavailable });
}

/** A release triage that an earlier release queued on Claude, which no node can
 * run. Codex reviews.
 * @param {TestServices} t - Test store
 * @param {{models?:string[],fallbacks?:string[]}} [options] - Codex models and
 * failover targets
 * @returns {Promise<string>} The held triage */
async function heldTriage(
  t,
  { models = ['gpt-a', 'gpt-b'], fallbacks = [] } = {}
) {
  const { settings, reviews, queue } = t.services;
  await settings.update('providers', { codex: { preferredModels: models } });
  await settings.update('swarm', {
    provider: 'codex',
    fallbacks,
    review: { provider: 'codex' },
  });
  await setup(t, { convergence: 'converge', softLimit: 1 });
  await reviews.tick();
  await finish(t, report(head, [finding()]), {
    baseCommit: head,
    model: 'gpt-a',
  });
  await settings.update('providers', {
    codex: { preferredModels: ['gpt-a', 'gpt-b'] },
  });
  await reviews.tick();
  const [triage] = await queue.list({ state: 'queued' });
  assert.equal(triage.createdBy, 'review-triage');
  await t.store.run(
    "UPDATE jobs SET provider = 'claude', model = NULL WHERE id = ?",
    [triage.id]
  );
  await settings.update('providers', { codex: { preferredModels: models } });
  return triage.id;
}

for (const [state, unavailable] of /** @type {const} */ ([
  ['signed out', claudeOut],
  ['not installed', noClaude],
])) {
  it(`moves a held triage off a provider that is ${state}, and audits it`, async () => {
    await using t = await createTestServices();
    const id = await heldTriage(t);
    const { queue, audit } = t.services;
    const lease = await queue.lease({ nodeId: 'node', unavailable });
    assert.equal(lease?.id, id);
    assert.equal(`${lease?.provider}:${lease?.model}`, 'codex:gpt-b');
    const items = await audit.list({ action: 'job.failover' });
    assert.equal(items.length, 1);
    assert.equal(items[0].target, id);
  });
}

it('keeps a held triage that only the reviewed model could take', async () => {
  await using t = await createTestServices();
  await heldTriage(t, { models: ['gpt-a'] });
  const lease = await t.services.queue.lease({
    nodeId: 'node',
    unavailable: claudeOut,
  });
  assert.equal(lease, null);
});

it('waits for the node of the set review provider before another one', async () => {
  await using t = await createTestServices();
  const id = await heldTriage(t, { fallbacks: ['copilot'] });
  await node(t, 'other', { ...claudeOut, codex: 'is signed out' });
  const { queue } = t.services;
  const early = await queue.lease({
    nodeId: 'other',
    unavailable: { ...claudeOut, codex: 'is signed out' },
  });
  assert.equal(early, null);
  const lease = await queue.lease({ nodeId: 'node', unavailable: claudeOut });
  assert.equal(lease?.id, id);
  assert.equal(lease?.provider, 'codex');
});

it('leaves a review queued while another node can run its provider', async () => {
  await using t = await createTestServices();
  await heldTriage(t);
  await node(t, 'other', {});
  const lease = await t.services.queue.lease({
    nodeId: 'node',
    unavailable: claudeOut,
  });
  assert.equal(lease, null);
});

/** @param {TestServices} t - Test store
 * @param {object} fields - What the job asks for
 * @param {string} by - Who queues it
 * @returns {Promise<string>} The job */
async function ordinary(t, fields, by) {
  await t.services.settings.update('swarm', { fallbacks: ['codex'] });
  await node(t, 'node', claudeOut);
  const project = await createProject(t.services);
  const job = await t.services.queue.enqueue(
    { project: project.id, title: 'work', prompt: 'edit', ...fields },
    { by }
  );
  return job.id;
}

for (const [name, fields, by, expected] of /** @type {const} */ ([
  ['a person named', { provider: 'claude' }, 'person:p_ana', undefined],
  ['the CLI named', { provider: 'claude' }, 'cli', undefined],
  ['an agent named', { provider: 'claude' }, 'job:j_parent', 'codex'],
  ['nobody named', {}, 'person:p_ana', 'codex'],
])) {
  it(`fails a signed-out job over only if ${name} its provider`, async () => {
    await using t = await createTestServices();
    await ordinary(t, fields, by);
    const lease = await t.services.queue.lease({
      nodeId: 'node',
      unavailable: claudeOut,
    });
    assert.equal(lease?.provider, expected);
  });
}

it('takes a model a person set as their choice of provider', async () => {
  await using t = await createTestServices();
  const id = await ordinary(t, {}, 'job:j_parent');
  await t.services.queue.setModel(
    id,
    { provider: 'claude' },
    { by: 'person:p_ana' }
  );
  const lease = await t.services.queue.lease({
    nodeId: 'node',
    unavailable: claudeOut,
  });
  assert.equal(lease, null);
});
