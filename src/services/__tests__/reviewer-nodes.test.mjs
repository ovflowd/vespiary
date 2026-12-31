import assert from 'node:assert/strict';
import { it } from 'node:test';

import { finding, finish, head, report, setup } from '#test/review.mjs';
import { createProject, createTestServices } from '#test/services.mjs';

/** @import {TestServices} from '#test/types.d.ts' */

const signedOut = { claude: 'is signed out' };

/** A worker without a Claude login, beside a primary that has one but takes no
 * jobs, with codex reviews.
 * @param {TestServices} t - Test store
 * @param {{models?:string[],other?:Record<string,string>}} [fleet] - Codex models, and what a second worker cannot run
 * @returns {Promise<void>} */
async function cluster(t, { models = ['gpt-a'], other } = {}) {
  const { nodes, queue, settings } = t.services;
  const register = async (
    /** @type {string} */ id,
    /** @type {Record<string,string>} */ unavailable,
    capacity = 4
  ) => {
    const role = id === 'primary' ? 'standalone' : 'member';
    await nodes.register({
      id,
      name: id,
      role,
      version: '1',
      platform: 'linux',
      capacity,
    });
    await queue.lease({ nodeId: id, capacity, unavailable });
  };
  await register('primary', {}, 0);
  await register('node', signedOut);
  if (other) {
    await register('other', other);
  }
  await settings.update('providers', { codex: { preferredModels: models } });
  await settings.update('swarm', {
    provider: 'codex',
    fallbacks: ['claude'],
    review: { provider: 'codex' },
  });
}

/** @param {TestServices} t - Test store whose series has one blocker left
 * @returns {Promise<string>} The work */
async function reachTriage(t) {
  const { reviews } = t.services;
  const work = await setup(t, { convergence: 'converge', softLimit: 1 });
  await reviews.tick();
  await finish(t, report(head, [finding()]), {
    baseCommit: head,
    model: 'gpt-a',
  });
  await reviews.tick();
  return work.id;
}

/** @param {TestServices} t - Test store
 * @returns {Promise<string>} Target of the queued triage */
async function triageTarget(t) {
  const [triage] = await t.services.queue.list({ state: 'queued' });
  assert.equal(triage?.createdBy, 'review-triage');
  return `${triage.provider}:${triage.model}`;
}

it('triages on another codex model when only a node without slots has Claude', async () => {
  await using t = await createTestServices();
  await cluster(t, { models: ['gpt-a', 'gpt-b'] });
  await reachTriage(t);
  const target = await triageTarget(t);
  assert.equal(target, 'codex:gpt-b');
});

it('asks the owner what to set up when no node can run an independent triage', async () => {
  await using t = await createTestServices();
  await cluster(t);
  const work = await reachTriage(t);
  const queued = await t.services.queue.list({ state: 'queued' });
  assert.equal(queued.length, 0);
  const root = await t.services.jobs.get(work);
  assert.equal(root.autopilot?.status, 'needs owner');
  const [request] = await t.services.approvals.list({ jobId: work });
  assert.match(request.summary, /Sign one in to another provider/);
});

it('triages on Claude once a node with slots has it', async () => {
  await using t = await createTestServices();
  await cluster(t, { models: ['gpt-a', 'gpt-b'], other: {} });
  await reachTriage(t);
  const target = await triageTarget(t);
  assert.match(target, /^claude:/);
});

for (const state of ['offline', 'draining', 'at its usage limit']) {
  const limited = state === 'at its usage limit';
  /** @type {Record<string,string>} */
  const other = limited ? { claude: 'hit its usage limit' } : {};
  for (const models of [['gpt-a', 'gpt-b'], ['gpt-a']]) {
    const expected = models.length > 1 ? 'codex:gpt-b' : 'claude';
    it(`triages on ${expected} while the Claude node is ${state}`, async () => {
      await using t = await createTestServices();
      const { nodes } = t.services;
      await cluster(t, { models, other });
      if (state === 'offline') {
        t.clock.advance(120_000);
        await nodes.heartbeat('node');
      }
      if (state === 'draining') {
        await nodes.setDraining('other', true, { by: 'tester' });
      }
      await reachTriage(t);
      const target = await triageTarget(t);
      assert.ok(target.startsWith(expected), target);
    });
  }
}

it('leaves a queue fix to codex when the only non-writer is signed out', async () => {
  await using t = await createTestServices();
  const { queue, reviews, settings } = t.services;
  // Only a released model can be told apart from the writer.
  await cluster(t, { models: ['gpt-5.4'] });
  // Without a model to name, nothing says Claude did not write the fix.
  await settings.update('providers', {
    claude: { preferredModels: ['claude-sonnet-4-6'] },
  });
  const project = await createProject(t.services);
  await queue.enqueue(
    {
      project: project.id,
      title: 'fix',
      prompt: 'edit',
      branch: 'topic',
      metadata: { mergeFix: 'j_failed' },
    },
    { by: 'tester' }
  );
  await finish(t, 'done', {
    commit: head,
    reportedModel: 'gpt-5.4',
    reportedModels: ['gpt-5.4'],
  });
  await reviews.tick();
  const [review] = await queue.list({ state: 'queued' });
  assert.equal(review.kind, 'review');
  assert.equal(review.provider, 'codex');
});
