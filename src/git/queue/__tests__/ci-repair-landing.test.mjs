/** @import { TestServices } from '#test/types.d.ts' */
/** @import { Lab } from './queue-lab.mjs' */

import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

import { control } from '../control.mjs';
import { processProject } from '../processor.mjs';
import { allow, asked, lands } from './orchestrator-approval-lab.mjs';
import { activateGrant, entriesOf, lab, settle } from './queue-lab.mjs';
import { policy as gated, repairs, script } from './repair-lab.mjs';

/** @param {TestServices} t - Scratch services
 * @param {Lab} repo - Fixture */
async function turnOn(t, repo) {
  const { projects } = t.services;
  const { providerOverrides } = await projects.get(repo.p.id);
  const overrides = { ...providerOverrides, ciRepair: { enabled: true } };
  repo.p = await projects.update(repo.p.id, { providerOverrides: overrides });
}

/** @param {TestServices} t - Scratch services
 * @param {Record<string,unknown>} policy - Queue settings
 * @returns {Promise<Lab>} A queue with a standing approval, and CI repairs on */
async function repairing(t, policy) {
  const repo = await lab(t, policy);
  await turnOn(t, repo);
  await activateGrant(repo);
  return repo;
}

/** Everybody lands on the standing approval here, unless a CI repair changes
 * what CI runs.
 * @param {Lab} repo - Fixture
 * @param {string} name - Its branch and file
 * @param {boolean} [ci] - Whether it repairs CI
 * @param {{also?:string,text?:string}} [more] - Another file it changes, and
 * what that one holds then
 * @returns {Promise<string>} Reviewed work in the queue */
async function submit(repo, name, ci = false, more = {}) {
  const { also = name, text = `${name}\n` } = more;
  const start = await repo.run('rev-parse', 'main');
  await repo.work('fetch', '-q', 'origin');
  await repo.work('switch', '-qC', name, start);
  await repo.commit(name, { [name]: `${name}\n`, [also]: text });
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

const WORKFLOW = 'Jenkinsfile';

for (const approvalMode of ['standing', 'automatic']) {
  it(`a CI repair of code lands like other work (${approvalMode})`, async () => {
    await using t = await createTestServices();
    const repo = await repairing(t, { approvalMode });
    const id = await submit(repo, 'repair', true);
    await settle(repo);
    const entries = await entriesOf(repo);
    assert.equal(entries.get(id)?.state, 'landed');
  });

  for (const file of [WORKFLOW, 'package-lock.json']) {
    it(`asks a person where it changes ${file} (${approvalMode})`, async () => {
      await using t = await createTestServices();
      const repo = await repairing(t, { approvalMode });
      const id = await submit(repo, 'repair', true, { also: file });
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
      const first = await submit(repo, 'repair', true, { also: WORKFLOW });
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

for (const also of [WORKFLOW, undefined]) {
  const what = also ? 'waits' : 'lands';
  it(`what the queue repairs of a CI repair ${what}`, async () => {
    await using t = await createTestServices();
    const repo = await repairing(t, { ...gated, autoLandAfterRepair: true });
    script(repo);
    const id = await submit(repo, 'bad', true, { also });
    const state = also ? 'needs decision' : 'landed';
    let repair = '';
    await settle(repo, async () => {
      const [found] = await repairs(repo);
      repair = found?.id ?? '';
      const entries = await entriesOf(repo);
      return entries.get(repair)?.state === state;
    });
    const entries = await entriesOf(repo);
    assert.equal(entries.get(repair)?.ciRepairWork, true);
    assert.equal(entries.get(id)?.state === 'landed', false);
  });
}

it('asks a person where a CI repair skips a test', async () => {
  await using t = await createTestServices();
  const repo = await repairing(t, {});
  const skipped = "it.skip('adds', () => {});\n";
  const id = await submit(repo, 'repair', true, {
    also: 'sum.test.mjs',
    text: skipped,
  });
  await assertAsks(repo, id);
});

it('the orchestrator lands a CI repair of code, not one of what CI runs', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, { approvalMode: 'per-entry', batchWaitSeconds: 0 });
  await turnOn(t, repo);
  await allow(repo);
  const code = await submit(repo, 'code', true);
  await lands(repo, code);
  const flow = await submit(repo, 'flow', true, { also: WORKFLOW });
  const context = await asked(repo, flow);
  assert.match(context, /Vespiary started this work itself/);
});

it('a batch lands without the CI repair in it', async () => {
  await using t = await createTestServices();
  const repo = await repairing(t, { batchSize: 3, batchWaitSeconds: 0 });
  const one = await submit(repo, 'one');
  const two = await submit(repo, 'two', true, { also: WORKFLOW });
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
