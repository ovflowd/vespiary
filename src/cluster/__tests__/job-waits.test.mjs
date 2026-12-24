import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { VERSION } from '#core/version.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { createProject } from '#test/services.mjs';

import { JOB_WAITS_FEATURE } from '../constants.mjs';
import { createClusterModule } from '../index.mjs';
import { createRemoteQueueClient } from '../remote-queue.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */

describe('what a job of a satellite waits for', () => {
  /** @type {TestDaemon} */
  let primary;

  before(async () => {
    primary = await startTestDaemon({ modules: [createClusterModule()] });
    await createProject(primary.services, 'demo');
  });

  after(async () => {
    await primary.stop();
  });

  /** @returns {Promise<ReturnType<typeof createRemoteQueueClient>>} A client with a node token */
  const satellite = async () => {
    const { token } = await primary.services.tokens.create({
      label: 'sat-waits',
      role: 'node',
    });

    return createRemoteQueueClient({ primaryUrl: primary.url, token });
  };

  it('is told by the primary: open sub-jobs and approvals, to the holder of the lease only', async () => {
    const { queue, approvals } = primary.services;
    const client = await satellite();
    const joined = await client.join({
      nodeId: 'n_waits',
      name: 'sat-waits',
      labels: [],
      capacity: 2,
      version: VERSION,
    });
    assert.ok(joined.primary.features?.includes(JOB_WAITS_FEATURE));
    const queued = await queue.enqueue(
      { project: 'demo', title: 'parent', prompt: 'split the work' },
      { by: 'test' }
    );
    const leased = await client.lease({ capacity: 2 });
    assert.equal(leased?.id, queued.id);
    const token = String(leased?.leaseToken);

    const nothing = await client.waits(queued.id, token);
    assert.deepEqual(nothing, { subJobs: 0, approvals: 0 });

    const child = await queue.enqueue(
      { project: 'demo', title: 'part', prompt: 'x', parent: queued.id },
      { by: `job:${queued.id}` }
    );
    const approval = await approvals.create({
      kind: 'custom',
      summary: 'May I?',
      requestedBy: `job:${queued.id}`,
      jobId: queued.id,
    });
    const both = await client.waits(queued.id, token);
    assert.deepEqual(both, { subJobs: 1, approvals: 1 });

    await queue.cancel(child.id, { by: 'test' });
    await approvals.cancel(approval.ref, { by: 'test' });
    const done = await client.waits(queued.id, token);
    assert.deepEqual(done, { subJobs: 0, approvals: 0 });

    await assert.rejects(client.waits(queued.id, 'not-the-token'), {
      code: 'E_CONFLICT',
    });
  });

  it('counts an approval the agent asked for with the token of its job, which names no job', async () => {
    const { queue, approvals, tokens } = primary.services;
    const client = await satellite();
    await client.join({
      nodeId: 'n_asks',
      name: 'sat-asks',
      labels: [],
      capacity: 2,
      version: VERSION,
    });
    const queued = await queue.enqueue(
      { project: 'demo', title: 'asks', prompt: 'do what needs a yes' },
      { by: 'test' }
    );
    const leased = await client.lease({ capacity: 2 });
    assert.equal(leased?.id, queued.id);
    const token = String(leased?.leaseToken);
    const own = await tokens.create({
      label: `job ${queued.id}`,
      role: 'agent',
      scope: `job:${queued.id}`,
    });
    const other = await tokens.create({ label: 'someone else', role: 'agent' });

    const foreign = await approvals.create({
      kind: 'custom',
      summary: 'May another?',
      requestedBy: 'token:someone else',
      requesterId: other.id,
    });
    const unasked = await client.waits(queued.id, token);
    assert.deepEqual(unasked, { subJobs: 0, approvals: 0 });

    const asked = await approvals.create({
      kind: 'custom',
      summary: 'May I?',
      requestedBy: `token:job ${queued.id}`,
      requesterId: own.id,
    });
    const waiting = await client.waits(queued.id, token);
    assert.deepEqual(waiting, { subJobs: 0, approvals: 1 });

    await approvals.cancel(asked.ref, { by: 'test' });
    await approvals.cancel(foreign.ref, { by: 'test' });
    const done = await client.waits(queued.id, token);
    assert.deepEqual(done, { subJobs: 0, approvals: 0 });
  });

  it('is not known to a satellite whose primary is older', async () => {
    const client = await satellite();

    // Nothing has told this client what the primary serves.
    assert.equal(client.supports(JOB_WAITS_FEATURE), null);
    const open = await client.waits('j_any', 'token');
    assert.equal(open, null);
  });
});
