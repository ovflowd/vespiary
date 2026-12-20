import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createGitModule } from '#git/index.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { createProject } from '#test/services.mjs';
import { waitUntil } from '#test/wait.mjs';

it('queues the exact review without an orchestrator and limits stopping to administrators', async () => {
  await using d = await startTestDaemon({ modules: [createGitModule()] });
  const { queue, tokens, jobs } = d.services;
  const project = await createProject(d.services);
  const job = await queue.enqueue(
    { project: project.id, title: 'Edit', prompt: 'Change', branch: 'topic' },
    { by: 'test' }
  );
  const leased = await queue.lease({ nodeId: 'node' });
  assert.ok(leased);
  const commit = 'a'.repeat(40);
  await queue.complete(job.id, leased.leaseToken, { metadata: { commit } });
  await waitUntil(
    async () => {
      const [review] = await queue.list();
      return review?.metadata.reviewCommit === commit;
    },
    { timeoutMs: 15000, what: 'the leader to schedule the pinned review' }
  );
  const path = `/api/v1/jobs/${job.id}/stop-autopilot`;
  const { token } = await tokens.create({
    role: 'orchestrator',
    label: 'supervisor',
  });
  const denied = await d.httpFetch(path, { method: 'POST', token });
  assert.equal(denied.status, 403);
  const loop = `/api/v1/jobs/${job.id}/review-loop`;
  const rejected = await d.httpFetch(loop, {
    method: 'POST',
    token,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'cancel' }),
  });
  assert.equal(rejected.status, 403);
  for (const action of ['pause', 'resume']) {
    const response = await d.adminFetch(loop, {
      method: 'POST',
      body: { action },
    });
    assert.equal(response.status, 200);
    const item = await jobs.get(job.id);
    assert.equal(
      item.autopilot?.status,
      action === 'pause' ? 'paused' : 'reviewing'
    );
  }
  const stopped = await d.adminFetch(path, { method: 'POST' });
  assert.equal(stopped.status, 200);
  const saved = await jobs.get(job.id);
  assert.equal(saved.autopilot?.status, 'stopped');
});
