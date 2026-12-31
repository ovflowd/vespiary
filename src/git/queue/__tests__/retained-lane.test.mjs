import assert from 'node:assert/strict';
import { it } from 'node:test';

import { MERGE_ROUTES } from '#api/routes/merge-queue.mjs';
import { addOwner, createTestServices } from '#test/services.mjs';

import { control } from '../control.mjs';
import { eachQueue } from '../each-queue.mjs';
import { laneBases, policyFor } from '../policy.mjs';
import { processProject } from '../processor.mjs';
import { readLane } from '../state.mjs';
import { activateGrant, lab, submitAll } from './queue-lab.mjs';

/** @import { TestServices } from '#test/types.d.ts' */

/** Checked work in the queue of `main`, which the project keeps beside the one
 * it serves once its default branch is written `origin/main`.
 * @param {TestServices} t - Services
 * @param {{approvalMode:'per-entry'|'standing'}} policy - How work lands
 * @returns {Promise<Awaited<ReturnType<typeof lab>> & {id:string}>} The fixture,
 * with its project as changed */
const retained = async (t, policy) => {
  const repo = await lab(t, policy);
  await addOwner(t, 'ada');
  const ids = await submitAll(repo, ['one']);
  if (policy.approvalMode === 'standing') {
    await activateGrant(repo, 'person:ada');
  } else {
    for (let i = 0; i < 8; i++) {
      await processProject(repo.ctx, repo.p);
      await repo.serve();
    }
  }
  const p = await t.services.projects.update(repo.p.id, {
    defaultBranch: 'origin/main',
  });
  const served = await policyFor(repo.ctx, p);
  assert.deepEqual(laneBases(served), ['origin/main', 'main']);
  return { ...repo, p, id: ids.one };
};

it('switches automatic enrollment of one queue only when an older one is kept', async () => {
  await using t = await createTestServices();
  const { ctx, p } = await retained(t, { approvalMode: 'per-entry' });
  await control(
    ctx,
    { action: 'automatic', id: p.id, base: 'main' },
    'person:ada',
    true
  );
  const project = await t.services.projects.get(p.id);
  const old = await readLane(ctx, project, 'main');
  const served = await readLane(ctx, project, 'origin/main');
  assert.deepEqual(project.providerOverrides, p.providerOverrides);
  assert.equal(old.automatic, true);
  assert.equal(served.automatic, undefined);
});

it('ends a standing approval in the kept queue once its giver loses the right', async () => {
  await using t = await createTestServices();
  const { ctx, p } = await retained(t, { approvalMode: 'standing' });
  await addOwner(t, 'bea');
  const before = await readLane(ctx, p, 'main');
  assert.equal(before.grant?.actor, 'person:ada');
  await t.services.people.update('ada', { roles: ['member'] });
  await eachQueue(ctx, (c, project, base) => processProject(c, project, base));
  const after = await readLane(ctx, p, 'main');
  assert.equal(after.grant, undefined);
});

it('names the kept queue and approves there without a base', async () => {
  await using t = await createTestServices();
  const { ctx, p, id } = await retained(t, { approvalMode: 'per-entry' });
  const lane = await readLane(ctx, p, 'main');
  const [work] = lane.entries;
  assert.equal(work?.state, 'needs decision');
  const input = {
    action: /** @type {const} */ ('approve'),
    id,
    expected: work.base,
    candidate: work.candidate,
  };
  const route = MERGE_ROUTES.find(spec => spec.method === 'POST');
  const auth = {
    role: 'admin',
    via: 'web',
    actor: 'passkey:Laptop',
    personId: 'ada',
    credentialId: 'key-ada',
  };
  await assert.rejects(
    async () =>
      route?.handler(
        /** @type {any} */ (ctx),
        /** @type {any} */ ({ auth, body: input }),
        /** @type {any} */ ({})
      ),
    { code: 'E_CONFIRM', message: `Land the tested work of ${id} on main` }
  );
  await control(ctx, input, 'person:ada', true);
  const approved = await readLane(ctx, p, 'main');
  assert.equal(approved.entries[0]?.state, 'approved');
});

for (const action of /** @type {const} */ (['revoke', 'pause'])) {
  it(`does not ${action} one of two queues without saying which`, async () => {
    await using t = await createTestServices();
    const { ctx, p } = await retained(t, { approvalMode: 'standing' });
    const command = { action, id: p.id };
    await assert.rejects(
      control(ctx, command, 'person:ada', true),
      /several merge queues \(origin\/main, main\)/
    );
    await control(ctx, { ...command, base: 'main' }, 'person:ada', true);
    const lane = await readLane(ctx, p, 'main');
    assert.equal(Boolean(lane.grant), action === 'pause');
    assert.equal(Boolean(lane.paused), action === 'pause');
  });
}
