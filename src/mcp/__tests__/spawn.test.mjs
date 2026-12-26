import assert from 'node:assert/strict';
import { it } from 'node:test';

import { startTestDaemon } from '#test/daemon.mjs';
import { call, connect, ok } from '#test/mcp-client.mjs';
import { createProject } from '#test/services.mjs';

import { createMcpModule } from '../index.mjs';

/** @import { Job } from '../../services/models.d.ts' */
/** @import { TestDaemon } from '../../__tests__/fixtures/types.d.ts' */
/** @import { TestContext } from 'node:test' */

it('holds worker spawns for approval and rejects permission expansion', async t => {
  const d = await startTestDaemon({ modules: [createMcpModule()] });
  t.after(() => d.stop());
  const project = await createProject(d.services);
  const { queue, jobs, tokens } = d.services;
  const parent = await queue.enqueue(
    {
      project: project.id,
      title: 'Audit',
      mode: 'ro',
      prompt: 'Review changes',
    },
    { by: 'owner' }
  );
  const worker = await tokens.create({
    label: 'worker',
    role: 'agent',
    scope: `job:${parent.id}`,
  });
  const client = await connect(d.url, worker.token);
  t.after(() => client.close());
  const args = {
    kind: 'followup',
    title: 'Inspect logs',
    prompt: 'Find slow operations',
  };
  const early = await call(client, 'job_spawn', args);
  assert.match(early.text, /E_FORBIDDEN/);
  const lease = await queue.lease({ nodeId: d.daemon.ctx.nodeId });
  assert.equal(lease?.id, parent.id);
  await queue.markRunning(parent.id, lease.leaseToken);
  for (const kind of ['sub', 'followup']) {
    const unassigned = await call(client, 'job_spawn', { ...args, kind });
    assert.match(unassigned.text, /E_FORBIDDEN/);
  }
  await d.services.memories.grant(worker.id);
  const denied = await call(client, 'job_spawn', { ...args, mode: 'rw' });
  assert.match(denied.text, /E_FORBIDDEN/);
  const res = await ok(client, 'job_spawn', args);
  const [entry] = res.data.created;
  assert.ok(entry.approvalRef);
  const child = await jobs.get(entry.id);
  assert.equal(child.metadata.providerLocked, true);
  assert.equal(child.mode, 'ro');
  assert.equal(child.state, 'parked');
  assert.equal(child.relations?.[0]?.id, parent.id);
  assert.equal(child.createdBy, `job:${parent.id}`);
});

/**
 * Open an orchestrator client with a source job and register per-test cleanup.
 * @param {TestContext} t - The current test
 * @returns
 * {Promise<{ d: TestDaemon;
 *   root: Job;
 *   client: Awaited<ReturnType<typeof connect>>;
 *   }>}
 */
const orchestratorSpawn = async t => {
  const d = await startTestDaemon({ modules: [createMcpModule()] });
  t.after(() => d.stop());
  const project = await createProject(d.services);
  const root = await d.services.queue.enqueue(
    { project: project.id, title: 'Build', prompt: 'Develop' },
    { by: 'owner' }
  );
  const token = await d.services.tokens.create({
    label: 'coordinator',
    role: 'orchestrator',
  });
  const client = await connect(d.url, token.token);
  t.after(() => client.close());

  return { d, root, client };
};

it('shares orchestrator splits and follow-ups with REST and preserves stack history', async t => {
  const { d, root, client } = await orchestratorSpawn(t);
  const part = { title: 'Test', prompt: 'Exercise the API', mode: 'ro' };
  const split = await ok(client, 'job_split', {
    job: root.id,
    parts: [part, { ...part, title: 'Docs' }],
  });
  const [child] = split.data.created;
  const follow = await ok(client, 'job_create_followup', {
    from_job: root.id,
    ...part,
    depends_on: [child.id],
  });
  const get = await d.adminFetch(`/api/v1/jobs/${root.id}`);
  assert.equal(get.status, 200);
  const body = /** @type {any} */ (await get.json());
  assert.equal(body.stack.length, 4);
  assert.equal(body.children.length, 2);
  assert.equal(body.followUps[0].id, follow.data.created[0].id);
  const detach = await d.adminFetch(`/api/v1/jobs/${child.id}/stack`, {
    method: 'POST',
    body: { detached: true },
  });
  assert.equal(detach.status, 200);
  const summary = await ok(client, 'job_get', { id: root.id });
  assert.equal(summary.data.job.children.length, 2);
});

it('queues none of a split when a part exceeds the spawn budget', async t => {
  const { root, client } = await orchestratorSpawn(t);
  const parts = Array.from({ length: 6 }, (_, index) => ({
    title: `Part ${index}`,
    prompt: 'Exercise the API',
  }));
  const refused = await call(client, 'job_split', { job: root.id, parts });
  assert.match(refused.text, /E_CONFLICT.*Spawn budget exceeded/);
  const source = await ok(client, 'job_get', { id: root.id });
  assert.deepEqual(source.data.job.children, []);
  const split = await ok(client, 'job_split', {
    job: root.id,
    parts: parts.slice(0, 5),
  });
  assert.equal(split.data.created.length, 5);
});
