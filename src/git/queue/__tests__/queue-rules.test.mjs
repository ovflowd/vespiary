import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

import { control } from '../control.mjs';
import { lanes } from '../merge.mjs';
import { readLane, saveLane } from '../state.mjs';
import { lab } from './queue-lab.mjs';

/** @import {TestServices} from '#test/types.d.ts' */
/** @import {Lane} from '../merge.mjs' */
/** @import {Lab} from './queue-lab.mjs' */

const ns = 'merge.queue';
const perEntry = { approvalMode: 'per-entry' };

/** Change settings like the dashboard does.
 * @param {Lab} repo - Fixture
 * @param {object} change - Queue settings
 * @param {object} [review] - Review settings */
async function edit(repo, change, review) {
  const { projects } = repo.t.services;
  const project = await projects.get(repo.p.id);
  const providerOverrides = /** @type {Record<string,any>} */ ({
    ...project.providerOverrides,
  });
  providerOverrides.mergeQueue = { ...providerOverrides.mergeQueue, ...change };
  if (review) {
    providerOverrides.review = review;
  }
  repo.p = await projects.update(repo.p.id, { providerOverrides });
}

/** @param {TestServices} t - Services
 * @returns {Promise<Lane[]>} Every stored queue */
async function rows({ services: { kv } }) {
  const keys = await kv.keys(ns);
  return Promise.all(keys.map(key => kv.get(ns, key)));
}

/** Queue settings and whether each kind of approved work joins by itself.
 * @type {[string, object, object, {autopilot:boolean,manual:boolean,shown:boolean}][]} */
const switches = [
  ['nothing set', {}, {}, { autopilot: true, manual: false, shown: true }],
  [
    'on',
    { queueReviewedWork: true },
    {},
    { autopilot: true, manual: true, shown: true },
  ],
  [
    'off',
    { queueReviewedWork: false },
    {},
    { autopilot: false, manual: false, shown: false },
  ],
  [
    'the old review setting off',
    { queueReviewedWork: true },
    { autoQueue: false },
    // Autopilot never asks the queue then.
    { autopilot: true, manual: true, shown: false },
  ],
  [
    'no autopilot',
    {},
    { enabled: false },
    { autopilot: true, manual: false, shown: false },
  ],
  [
    'on without autopilot',
    { queueReviewedWork: true },
    { enabled: false, autoQueue: false },
    { autopilot: true, manual: true, shown: true },
  ],
];

for (const [name, mergeQueue, review, expected] of switches) {
  it(`shows whether approved work joins by itself: ${name}`, async () => {
    await using t = await createTestServices();
    const repo = await lab(t, perEntry);
    const { ctx } = repo;
    repo.p = await t.services.projects.update(repo.p.id, {
      providerOverrides: {
        mergeQueue: { enabled: true, ...mergeQueue },
        review: { enabled: true, ...review },
      },
    });
    for (const autopilot of [true, false]) {
      const read = readLane(ctx, repo.p, undefined, { autopilot });
      if (expected[autopilot ? 'autopilot' : 'manual']) {
        await read;
      } else {
        await assert.rejects(read, /automatic enrollment/);
      }
    }
    const [lane] = await lanes(ctx);
    assert.equal(lane.automatic, expected.shown);
  });
}

it('writes the one switch for approved work to the project', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, { ...perEntry, checks: [['npm', 'test']] });
  const { ctx, p } = repo;
  const { projects } = t.services;
  await edit(repo, { batchSize: 3 }, { enabled: true, autoQueue: false });
  /**
   * @param {'automatic'|'manual'} action - Choice on the queue page
   * @returns {Promise<Record<string, any>>} The request's detail after the choice.
   */
  const choose = async action => {
    await control(ctx, { action, id: p.id }, 'owner', true);
    const { providerOverrides } = await projects.get(p.id);
    const [lane] = await lanes(ctx);
    const stored = await rows(t);
    assert.ok(stored.every(row => !('automatic' in row)));
    return /** @type {Record<string,any>} */ ({
      ...providerOverrides,
      shown: lane.automatic,
    });
  };
  const off = await choose('manual');
  assert.partialDeepStrictEqual(off, {
    land: { enabled: true, checks: [['npm', 'test']] },
    mergeQueue: { batchSize: 3, queueReviewedWork: false },
    review: { enabled: true },
    shown: false,
  });
  assert.deepEqual(off.review, { enabled: true });
  const on = await choose('automatic');
  assert.deepEqual(on.mergeQueue, { batchSize: 3, queueReviewedWork: true });
  assert.equal(on.shown, true);
  await assert.rejects(
    control(ctx, { action: 'manual', id: p.id }, 'agent', false),
    /Owner approval required/
  );
});

it('does not change the switch if a pass saves the queue at the same time', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, perEntry);
  const { ctx, p } = repo;
  const { audit, kv, projects } = t.services;
  const { transaction } = kv;
  kv.transaction = /** @type {any} */ (
    async (/** @type {any} */ change) => {
      kv.transaction = transaction;
      const lane = await readLane(ctx, p);
      await saveLane(ctx, lane, { ...lane, paused: true });
      return transaction(change);
    }
  );
  const command = /** @type {const} */ ({ action: 'manual', id: p.id });
  await assert.rejects(control(ctx, command, 'owner', true), /Queue changed/);
  const project = await projects.get(p.id);
  assert.deepEqual(project.providerOverrides, p.providerOverrides);
  const none = await audit.list({ action: 'merge.manual' });
  assert.deepEqual(none, []);

  await control(ctx, command, 'owner', true);
  const recorded = await audit.list({ action: 'merge.manual' });
  assert.equal(recorded.length, 1);
});

it('has one switch for the project, which every branch shows', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, {
    ...perEntry,
    baseBranches: ['main', 'release'],
    queueReviewedWork: true,
  });
  const { ctx, p } = repo;
  const queues = await lanes(ctx);
  assert.deepEqual(
    queues.map(({ base, automatic }) => [base, automatic]),
    [
      ['main', true],
      ['release', true],
    ]
  );
  const off = { action: /** @type {const} */ ('manual'), id: p.id };
  await control(ctx, { ...off, base: 'release' }, 'o', true);
  const project = await t.services.projects.get(p.id);
  assert.deepEqual(project.providerOverrides.mergeQueue, {
    .../** @type {object} */ (p.providerOverrides.mergeQueue),
    queueReviewedWork: false,
  });
  const after = await lanes(ctx);
  assert.deepEqual(
    after.map(({ automatic }) => automatic),
    [false, false]
  );
});
