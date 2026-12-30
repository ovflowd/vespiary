/** @import { TestServices } from '#test/types.d.ts' */
/** @import { Lab } from './queue-lab.mjs' */

import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

import { control } from '../control.mjs';
import { processProject } from '../processor.mjs';
import { activateGrant, entriesOf, lab, settle } from './queue-lab.mjs';
import { policy as gated, repairs, script } from './repair-lab.mjs';

/** @param {TestServices} t - Scratch services
 * @param {Record<string,unknown>} policy - Queue settings
 * @returns {Promise<Lab>} A queue with a standing approval, and CI repairs on */
async function repairing(t, policy) {
  const repo = await lab(t, policy);
  const { projects } = t.services;
  const { providerOverrides } = await projects.get(repo.p.id);
  const overrides = { ...providerOverrides, ciRepair: { enabled: true } };
  repo.p = await projects.update(repo.p.id, { providerOverrides: overrides });
  await activateGrant(repo);
  return repo;
}

/** Everybody lands on the standing approval here, unless a CI repair is in it.
 * @param {Lab} repo - Fixture
 * @param {string} name - Its branch and file
 * @param {boolean} [ci] - Whether it repairs CI
 * @returns {Promise<string>} Reviewed work in the queue */
async function submit(repo, name, ci = false) {
  const start = await repo.run('rev-parse', 'main');
  await repo.work('fetch', '-q', 'origin');
  await repo.work('switch', '-qC', name, start);
  await repo.commit(name, { [name]: `${name}\n` });
  const { enqueue } = repo.queue;
  if (ci) {
    repo.queue.enqueue = input =>
      enqueue(
        { ...input, metadata: { ciRepair: 'r', ciRepairWork: true } },
        { by: 'ci-repair' }
      );
  }
  const item = await repo.submit(start);
  repo.queue.enqueue = enqueue;
  await repo.review(item);
  return item.id;
}

/** @param {Lab} repo - Fixture
 * @param {string} id - Work
 * @returns {() => Promise<boolean>} Whether it waits for a person */
const asks = (repo, id) => async () => {
  const entries = await entriesOf(repo);
  return entries.get(id)?.state === 'needs decision';
};

/** @param {Lab} repo - Fixture
 * @param {string} id - Work */
async function assertAsks(repo, id) {
  await settle(repo, asks(repo, id));
  // Further passes and a new approval change nothing.
  await activateGrant(repo);
  await processProject(repo.ctx, repo.p);
  await processProject(repo.ctx, repo.p);
  const entries = await entriesOf(repo);
  const entry = entries.get(id);
  assert.equal(entry?.state, 'needs decision', entry?.reason);
}

for (const approvalMode of ['standing', 'automatic']) {
  for (const autoLandAfterRepair of [true, false]) {
    it(`a CI repair asks a person (${approvalMode}, ${autoLandAfterRepair})`, async () => {
      await using t = await createTestServices();
      const repo = await repairing(t, { approvalMode, autoLandAfterRepair });
      const plain = await submit(repo, 'plain');
      await settle(repo);
      const before = await entriesOf(repo);
      assert.equal(before.get(plain)?.state, 'landed');
      const id = await submit(repo, 'repair', true);
      await assertAsks(repo, id);
      const entries = await entriesOf(repo);
      const { candidate, base } = entries.get(id) ?? {};
      const yes = { action: 'approve', id, candidate, expected: base };
      await control(
        repo.ctx,
        /** @type {Parameters<typeof control>[1]} */ (yes),
        'person:operator',
        true
      );
      await settle(repo);
      const after = await entriesOf(repo);
      assert.equal(after.get(id)?.state, 'landed');
    });
  }
}

for (const by of ['person:ada', 'review-autopilot']) {
  for (const how of ['round', 'rerun']) {
    it(`so does a ${how} of a CI repair by ${by}`, async () => {
      await using t = await createTestServices();
      const repo = await repairing(t, {});
      const first = await submit(repo, 'repair', true);
      const start = await repo.run('rev-parse', 'main');
      await repo.commit('more', { more: 'more\n' });
      const { enqueue } = repo.queue;
      repo.queue.enqueue = input =>
        enqueue(
          how === 'round'
            ? { ...input, parentId: first, metadata: { originalBase: start } }
            : { ...input, metadata: { rerunOf: first } },
          { by }
        );
      const next = await repo.submit(start);
      repo.queue.enqueue = enqueue;
      await repo.review(next);
      await assertAsks(repo, next.id);
    });
  }
}

it('so does what the queue repairs of a CI repair', async () => {
  await using t = await createTestServices();
  const repo = await repairing(t, { ...gated, autoLandAfterRepair: true });
  script(repo);
  const id = await submit(repo, 'bad', true);
  let repair = '';
  await settle(repo, async () => {
    const [found] = await repairs(repo);
    repair = found?.id ?? '';
    const entries = await entriesOf(repo);
    return entries.get(repair)?.state === 'needs decision';
  });
  const entries = await entriesOf(repo);
  assert.equal(entries.get(repair)?.ciRepairWork, true);
  assert.notEqual(entries.get(id)?.state, 'landed');
});

it('a batch lands without the CI repair in it', async () => {
  await using t = await createTestServices();
  const repo = await repairing(t, { batchSize: 3, batchWaitSeconds: 0 });
  const one = await submit(repo, 'one');
  const two = await submit(repo, 'two', true);
  const three = await submit(repo, 'three');
  const states = async () => {
    const entries = await entriesOf(repo);
    return [one, two, three].map(id => entries.get(id)?.state);
  };
  const expected = ['landed', 'needs decision', 'landed'];
  await settle(repo, async () => {
    const now = await states();
    return now.join() === expected.join();
  });
  const end = await states();
  assert.deepEqual(end, expected);
});
