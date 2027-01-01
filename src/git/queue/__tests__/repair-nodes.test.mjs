import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';
import { reviewedAccount } from '#test/terms.mjs';

import { smallModel } from '../../ci/repair.mjs';
import { setup } from './train-fixture.mjs';

/** @import { TestServices } from '#test/types.d.ts' */
/** @import { Entry } from '../types.d.ts' */

/** The node that runs the fixture's jobs, without one of the logins.
 * @param {TestServices} t - Test store
 * @param {string} [provider] - The login it lacks */
async function signedOutNode({ services }, provider = 'claude') {
  await services.nodes.register({
    id: 'node',
    name: 'box',
    role: 'standalone',
    version: '1',
    platform: 'linux',
  });
  await services.queue.lease({
    nodeId: 'node',
    unavailable: { [provider]: 'is signed out' },
  });
}

const hunk = {
  path: 'a',
  before: '',
  after: '',
  main: 'one',
  incoming: 'two',
};
const replay = { files: ['a'], intent: 'both', hunks: [hunk] };

/** @param {TestServices} t - Test store
 * @param {string[]} repairModels - Ladder, preferred first
 * @param {boolean} [requireLightweightReview] - Whether another model reviews
 * @param {string} [lacks] - The login the node lacks
 * @returns {Promise<Awaited<ReturnType<typeof setup>> & {entry:Entry}>}
 * The fixture, after its replay stopped at a conflict */
async function conflicted(
  t,
  repairModels,
  requireLightweightReview = false,
  lacks = 'claude'
) {
  await signedOutNode(t, lacks);
  const repo = await setup(t, {
    checks: [['npm', 'test']],
    repairModels,
    requireLightweightReview,
  });
  const { add, run, step, finish, moved } = repo;
  await add();
  await run('branch', '-f', 'main', moved);
  await step();
  await finish('INTEGRATED', { baseCommit: moved, committed: false, replay });
  const entry = await step();
  return { ...repo, entry };
}

/** @param {TestServices} t - Test store
 * @returns {Promise<string>} Target of the queued job */
async function queuedTarget({ services }) {
  const [job] = await services.queue.list({ state: 'queued' });
  return `${job?.provider}:${job?.model}`;
}

it('repairs a conflict with a model that a node can run', async () => {
  await using t = await createTestServices();
  const { entry } = await conflicted(t, ['claude:sonnet', 'codex:gpt-5.4']);
  const target = await queuedTarget(t);
  assert.equal(target, 'codex:gpt-5.4', entry.reason);
});

for (const [name, models, review] of /** @type {const} */ ([
  ['repair', ['claude:sonnet'], false],
  ['review', ['claude:opus', 'codex:gpt-5.4'], true],
])) {
  it(`says why when no node can run a ${name} model`, async () => {
    await using t = await createTestServices();
    const { entry } = await conflicted(t, [...models], review);
    const queued = await t.services.queue.list({ state: 'queued' });
    assert.equal(queued.length, 0);
    assert.equal(entry.state, 'failed');
    assert.equal(entry.awaitsNode, true);
    assert.match(String(entry.reason), /No node with job slots can run/);
  });
}

/** @param {Awaited<ReturnType<typeof conflicted>>} repo - Conflict being repaired
 * @returns {Promise<Entry>} The entry once the answer waits for its review */
async function answered({ finish, step, moved, head }) {
  await finish('["one two"]', { model: 'gpt-5.4', repairModel: 'gpt-5.4' });
  await step();
  await finish('INTEGRATED', {
    baseCommit: moved,
    commit: head,
    committed: true,
    pushed: true,
    commits: 1,
    mergeBranch: 'candidate',
    replay: {
      ...replay,
      hunks: [{ ...hunk, resolution: 'one two' }],
      comparison: 'combined',
      equivalent: false,
    },
  });
  return step();
}

const ladder = ['codex:gpt-5.4', 'claude:opus', 'codex:gpt-5.4-mini'];

it('has a repair reviewed by a model that a node can run', async () => {
  await using t = await createTestServices();
  const repo = await conflicted(t, ladder, true);
  const entry = await answered(repo);
  const target = await queuedTarget(t);
  assert.equal(target, 'codex:gpt-5.4-mini', entry.reason);
});

for (const [set, expected] of /** @type {const} */ ([
  ['codex', 'codex:gpt-5.4-mini'],
  [null, 'claude:opus'],
])) {
  it(`has a repair reviewed on ${expected} with ${set} set for reviews`, async () => {
    await using t = await createTestServices();
    const repo = await conflicted(t, ladder, true, 'grok');
    await t.services.settings.update('swarm', { review: { provider: set } });
    const entry = await answered(repo);
    const target = await queuedTarget(t);
    assert.equal(target, expected, entry.reason);
  });
}

it('looks for a CI cause with a model that a node can run', async () => {
  await using t = await createTestServices();
  // The default order starts with Codex.
  await signedOutNode(t, 'codex');
  for (const provider of /** @type {const} */ (['claude', 'codex'])) {
    await reviewedAccount(t.services, {
      provider,
      label: provider,
      authKind: 'api_key',
      secret: 'fake',
    });
  }
  const project = await t.services.projects.create({
    name: 'web',
    sourceKind: 'git',
    source: 'https://example.test/acme/web.git',
  });
  await t.services.settings.update('swarm', { provider: 'claude' });
  const target = await smallModel(
    /** @type {Parameters<typeof smallModel>[0]} */ (
      /** @type {unknown} */ ({
        services: t.services,
        host: { now: () => t.clock.now() },
      })
    ),
    project
  );
  assert.equal(target.provider, 'claude');
});
