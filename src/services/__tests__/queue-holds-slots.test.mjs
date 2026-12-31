import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createProject, createTestServices } from '#test/services.mjs';

/** @import { TestServices } from '#test/types.d.ts' */

/** A primary that is signed in to Claude but takes no jobs.
 * @param {TestServices} t - Test store
 * @param {boolean} worker - Add a worker without a Claude login
 * @returns {Promise<(extra?: object) => Promise<string|null>>} Queue a job and
 * ask why it is held */
async function fleet({ services }, worker) {
  const { nodes, queue } = services;
  const join = async (
    /** @type {string} */ id,
    /** @type {number} */ capacity,
    /** @type {Record<string,string>} */ unavailable
  ) => {
    const role = capacity ? 'member' : 'standalone';
    await nodes.register({ id, name: id, role, version: '1', capacity });
    await queue.lease({ nodeId: id, capacity, unavailable });
  };
  await join('primary', 0, {});
  if (worker) {
    await join('worker', 4, { claude: 'is signed out' });
  }
  const project = await createProject(services);
  return async (extra = {}) => {
    const job = await queue.enqueue(
      { project: project.id, title: 'work', prompt: 'edit', ...extra },
      { by: 'tester' }
    );
    const all = await nodes.list();
    return queue.jobHold(job.id, all);
  };
}

it('names what the nodes with job slots lack', async () => {
  await using t = await createTestServices();
  const hold = await fleet(t, true);
  const reason = await hold({ provider: 'claude' });
  assert.equal(reason, 'Claude Code is signed out on worker');
});

it('says that no node has a job slot', async () => {
  await using t = await createTestServices();
  const hold = await fleet(t, false);
  const reason = await hold();
  assert.equal(reason, 'no online node with job slots can run it');
  const pinned = await hold({ nodeAffinity: 'primary' });
  assert.equal(pinned, 'primary has no job slots');
});

it('does not hold the candidate that a node without slots may sign', async () => {
  await using t = await createTestServices();
  const { queue, nodes } = t.services;
  await fleet(t, false);
  const [project] = await t.services.projects.list();
  const job = await queue.enqueue(
    {
      project: project.id,
      title: 'sign',
      prompt: 'integrate',
      mode: 'rw',
      nodeAffinity: 'primary',
      metadata: {
        deterministic: true,
        requireSignature: true,
        mergeHead: 'a'.repeat(40),
      },
    },
    { by: 'merge-queue' }
  );
  const all = await nodes.list();
  const reason = await queue.jobHold(job.id, all);
  assert.equal(reason, null);
});
