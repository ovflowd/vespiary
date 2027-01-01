import assert from 'node:assert/strict';
import { it } from 'node:test';

import {
  awaitRetry,
  changes,
  finding,
  finish,
  head,
  report,
  setup,
} from '#test/review.mjs';
import { createProject, createTestServices } from '#test/services.mjs';
import { reviewedAccount } from '#test/terms.mjs';

/** @import {TestServices} from '#test/types.d.ts' */

const by = { by: 'tester' };

/** Codex reviews, while an account of the orchestrator makes Claude a candidate
 * too, listed first among the fallbacks.
 * @param {TestServices} t - Test store
 * @param {{models?:string[],set?:'codex'|null}} [options] - Codex models, and
 * the review provider */
async function configure(t, { models, set = 'codex' } = {}) {
  const { settings } = t.services;
  await reviewedAccount(t.services, {
    provider: 'claude',
    label: 'orchestrator',
    authKind: 'api_key',
    secret: 'fake',
  });
  await settings.update('providers', {
    codex: { preferredModels: models ?? ['gpt-a', 'gpt-b'] },
  });
  await settings.update('swarm', {
    provider: 'codex',
    fallbacks: ['claude'],
    review: { provider: set },
  });
}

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

/** @param {TestServices} t - Test store
 * @returns {Promise<string>} Target of the queued job */
async function queued(t) {
  const [job] = await t.services.queue.list({ state: 'queued' });
  return `${job?.provider}:${job?.model}`;
}

/** @param {TestServices} t - Configured store
 * @param {Record<string,unknown>} [review] - Project options */
async function reachTriage(t, review = {}) {
  const { reviews } = t.services;
  await setup(t, { convergence: 'converge', softLimit: 1, ...review });
  await reviews.tick();
  await finish(t, report(head, [finding()]), {
    baseCommit: head,
    model: 'gpt-a',
  });
  await reviews.tick();
}

/** @typedef {[string,Parameters<typeof configure>[1],Record<string,unknown>,RegExp]} Case */

for (const [name, options, review, expected] of /** @type {Case[]} */ ([
  ['another model of the set provider', {}, {}, /^codex:gpt-b$/],
  [
    'the provider of the project reviewer',
    { set: null },
    { reviewer: { provider: 'codex' } },
    /^codex:gpt-b$/,
  ],
  ['another provider while none is set', { set: null }, {}, /^claude:/],
  [
    'another provider without a second model',
    { models: ['gpt-a'] },
    {},
    /^claude:/,
  ],
])) {
  it(`triages on ${name}`, async () => {
    await using t = await createTestServices();
    await configure(t, options);
    await reachTriage(t, review);
    const target = await queued(t);
    assert.match(target, expected);
  });
}

for (const [state, reason, expected] of /** @type {const} */ ([
  ['at its usage limit', 'hit its usage limit', /^codex:gpt-b$/],
  ['signed out everywhere', 'is signed out', /^claude:/],
])) {
  it(`triages while the set provider is ${state}`, async () => {
    await using t = await createTestServices();
    await configure(t);
    await node(t, 'node', { codex: reason });
    await reachTriage(t);
    const target = await queued(t);
    assert.match(target, expected);
  });
}

it('waits for the set provider on an offline node', async () => {
  await using t = await createTestServices();
  await configure(t);
  await node(t, 'other', {});
  await node(t, 'node', { codex: 'is signed out' });
  t.clock.advance(120_000);
  await t.services.nodes.heartbeat('node');
  await reachTriage(t);
  const target = await queued(t);
  assert.equal(target, 'codex:gpt-b');
});

it('rules on a dispute with another model of the set provider', async () => {
  await using t = await createTestServices();
  await configure(t);
  const { reviews } = t.services;
  await setup(t);
  await reviews.tick();
  await finish(t, changes, { baseCommit: head, model: 'gpt-a' });
  await reviews.tick();
  await finish(t, 'B1 disputed: the guard rejects it', { commit: head });
  await reviews.tick();
  const target = await queued(t);
  assert.equal(target, 'codex:gpt-b');
});

it('reviews a queue fix on a non-writer of the set provider', async () => {
  await using t = await createTestServices();
  await configure(t, { models: ['gpt-5.4', 'gpt-5.4-mini'] });
  await t.services.settings.update('providers', {
    claude: { preferredModels: ['claude-sonnet-4-6'] },
  });
  await node(t, 'node', {});
  const { reviews, queue } = t.services;
  const project = await createProject(t.services);
  await queue.enqueue(
    {
      project: project.id,
      title: 'fix',
      prompt: 'edit',
      branch: 'topic',
      metadata: { mergeFix: 'j_failed' },
    },
    by
  );
  await finish(t, 'done', {
    commit: head,
    reportedModel: 'gpt-5.4',
    reportedModels: ['gpt-5.4'],
  });
  await reviews.tick();
  const target = await queued(t);
  assert.equal(target, 'codex:gpt-5.4-mini');
});

it('stays on the set provider after another one declined the review', async () => {
  await using t = await createTestServices();
  await configure(t);
  const { reviews, queue, settings } = t.services;
  await settings.update('swarm', { fallbacks: ['copilot'] });
  await setup(t, { convergence: 'converge' });
  await reviews.tick();
  const [first] = await queue.list({ state: 'queued' });
  await queue.setModel(first.id, { provider: 'claude' }, by);
  await finish(t, 'I decline this review.');
  await reviews.tick();
  await awaitRetry(t, 15000);
  const [fresh] = await queue.list({ state: 'queued' });
  assert.equal(fresh.provider, 'codex');
});

/** @param {TestServices} t - Configured store
 * @returns {Promise<string>} The retry after a policy refusal of codex */
async function refused(t) {
  const { reviews, queue } = t.services;
  await setup(t);
  await reviews.tick();
  await finish(t, 'content_policy_violation', {
    baseCommit: head,
    model: 'gpt-a',
  });
  await reviews.tick();
  await awaitRetry(t, 15000);
  const [retry] = await queue.list({ state: 'queued' });
  return retry.id;
}

it('retries a refused review on another model of the set provider', async () => {
  await using t = await createTestServices();
  await configure(t);
  await refused(t);
  const target = await queued(t);
  assert.equal(target, 'codex:gpt-b');
});

it('moves a refused retry to the set provider first at lease time', async () => {
  await using t = await createTestServices();
  await configure(t);
  const { queue, settings } = t.services;
  await settings.update('swarm', { fallbacks: ['copilot'] });
  const id = await refused(t);
  await queue.setModel(id, { provider: 'claude' }, by);
  const lease = await queue.lease({ nodeId: 'node', signedOut: ['claude'] });
  assert.equal(lease?.provider, 'codex');
});

it('stays on the set provider while the primary account waits', async () => {
  await using t = await createTestServices();
  await configure(t);
  const codex = await reviewedAccount(t.services, {
    provider: 'codex',
    label: 'reviews',
    authKind: 'api_key',
    secret: 'fake',
  });
  const { reviews, accounts } = t.services;
  await setup(t, { convergence: 'converge', softLimit: 1 });
  await reviews.tick();
  await finish(t, report(head, [finding()]), {
    baseCommit: head,
    model: 'gpt-a',
  });
  const until = t.clock.now() + 3_600_000;
  await accounts.setCooldown(codex.id, { until, error: 'usage limit' });
  await reviews.tick();
  const target = await queued(t);
  assert.equal(target, 'codex:gpt-b');
});

const MINUTE = 60_000;
const DOWN = { codex: 'is signed out' };

/** A queued review on codex beside the node `laptop`, which could run it.
 * @param {TestServices} t - Test store
 * @param {Record<string,string>} [laptop] - What the laptop cannot run */
async function queuedBeside(t, laptop = {}) {
  await configure(t);
  await node(t, 'node', {});
  await node(t, 'laptop', laptop);
  await setup(t);
  await t.services.reviews.tick();
}

/** @param {TestServices} t - Test store
 * @param {Record<string,string>} [unavailable] - What `node` cannot run
 * @returns {Promise<{provider:string|undefined,hold:string|null}>} What `node`
 * got, else why the review is held */
async function poll(t, unavailable = DOWN) {
  const { queue, nodes } = t.services;
  await nodes.heartbeat('node');
  const lease = await queue.lease({ nodeId: 'node', unavailable });
  const [job] = await queue.list({ state: 'queued' });
  const known = await nodes.list();
  assert.ok(job || lease);
  let hold = null;
  if (job) {
    hold = await queue.jobHold(job.id, known);
  }
  return { provider: lease?.provider, hold };
}

for (const [state, offer, change] of /** @type {const} */ ([
  ['offline', {}, async () => {}],
  [
    'draining',
    {},
    async (/** @type {TestServices} */ t) => {
      await t.services.nodes.setDraining('laptop', true, by);
      await t.services.nodes.heartbeat('laptop');
    },
  ],
  [
    'at its usage limit',
    { codex: 'hit its usage limit' },
    async (/** @type {TestServices} */ t) => {
      await t.services.nodes.heartbeat('laptop');
    },
  ],
])) {
  it(`takes a listed fallback after 5 minutes of a node ${state}`, async () => {
    await using t = await createTestServices();
    await queuedBeside(t, offer);
    t.clock.advance(4 * MINUTE);
    await change(t);
    const early = await poll(t);
    assert.equal(early.provider, undefined);
    t.clock.advance(MINUTE);
    await change(t);
    const late = await poll(t);
    assert.equal(late.provider, 'claude');
  });
}

it('says why a review waits for a node that is away', async () => {
  await using t = await createTestServices();
  await queuedBeside(t);
  t.clock.advance(2 * MINUTE);
  const { hold } = await poll(t);
  assert.equal(hold, 'OpenAI Codex is signed out');
  const { queue, nodes } = t.services;
  const known = await nodes.list();
  const held = await queue.holds(known);
  assert.deepEqual(held.reasons, { 'OpenAI Codex is signed out': 1 });
});

it('leaves an old review to a node seen seconds ago', async () => {
  await using t = await createTestServices();
  await queuedBeside(t);
  t.clock.advance(60 * MINUTE);
  await t.services.nodes.heartbeat('laptop');
  t.clock.advance(5_000);
  const { provider } = await poll(t);
  assert.equal(provider, undefined);
});

it('moves without a listed fallback after a node is gone for days', async () => {
  await using t = await createTestServices();
  await queuedBeside(t);
  await t.services.settings.update('swarm', { fallbacks: [] });
  t.clock.advance(30 * 24 * 60 * MINUTE);
  const { provider } = await poll(t);
  assert.equal(provider, 'claude');
});

it('keeps a refused retry queued while only an away node could run it', async () => {
  await using t = await createTestServices();
  await configure(t);
  await node(t, 'node', {});
  await node(t, 'laptop', {});
  await refused(t);
  t.clock.advance(60 * MINUTE);
  const { hold } = await poll(t, { ...DOWN, claude: 'is signed out' });
  assert.equal(hold, 'OpenAI Codex is signed out');
});
