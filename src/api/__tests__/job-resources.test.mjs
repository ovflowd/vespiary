import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createProject, createTestServices } from '#test/services.mjs';

import { jobResources } from '../routes/job-resources.mjs';

/** @import { RouteContext } from '../types.d.ts' */

it('reports a memory hold only while the job runs', async () => {
  await using t = await createTestServices();
  const { queue, samples, jobs } = t.services;
  const project = await createProject(t.services);
  const ctx = /** @type {RouteContext} */ (/** @type {unknown} */ (t));
  await queue.enqueue(
    { project: project.id, title: 'build', prompt: 'p' },
    { by: 'test' }
  );
  const job = await queue.lease({ nodeId: 'n1' });
  assert.ok(job);
  await queue.markRunning(job.id, job.leaseToken, {});
  await samples.record({
    subjectKind: 'job',
    subjectId: job.id,
    nodeId: 'n1',
    rssBytes: 1024,
    data: { pausedForMemory: true, heldByMemoryLimit: true },
  });
  const running = await jobs.get(job.id);
  const held = await jobResources(ctx, running);
  assert.equal(held.pausedForMemory, true);
  assert.equal(held.heldByMemoryLimit, true);

  await queue.complete(job.id, job.leaseToken, { resultSummary: 'done' });
  const finished = await jobs.get(job.id);
  const after = await jobResources(ctx, finished);
  assert.equal(after.pausedForMemory, false);
  assert.equal(after.heldByMemoryLimit, false);
  assert.equal(after.memoryBytes, 1024);
});
