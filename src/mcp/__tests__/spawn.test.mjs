import assert from 'node:assert/strict';
import { it } from 'node:test';

import { startTestDaemon } from '#test/daemon.mjs';
import { call, connect, ok } from '#test/mcp-client.mjs';
import { createProject } from '#test/services.mjs';
import { withStore } from '#test/sessions.mjs';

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
  assert.equal(child.metadata.providerLocked, undefined);
  assert.equal(child.provider, parent.provider);
  assert.equal(child.mode, 'ro');
  assert.equal(child.state, 'parked');
  assert.equal(child.relations?.[0]?.id, parent.id);
  assert.equal(child.createdBy, `job:${parent.id}`);

  // The worker is cancelled after its request was let in.
  const { holdJob } = d.services.runners;
  t.mock.method(
    d.services.runners,
    'holdJob',
    async (/** @type {Parameters<typeof holdJob>} */ ...held) => {
      await queue.cancel(parent.id, { by: 'owner', cascade: true });

      return holdJob(...held);
    }
  );
  const late = await call(client, 'job_spawn', args);
  assert.match(late.text, /E_FORBIDDEN.*running workers/);
  const all = await jobs.list();
  const spawned = all.filter(job => job.createdBy === child.createdBy);
  assert.deepEqual(
    spawned.map(({ id }) => id),
    [child.id]
  );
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

it('says which branch each part is for and takes another one', async t => {
  const { d, root, client } = await orchestratorSpawn(t);
  const source = { project: root.projectId, title: 'Build', prompt: 'Develop' };
  const { queue } = d.services;
  const actor = { by: 'owner' };
  const next = await queue.enqueue({ ...source, baseRef: 'next' }, actor);
  const part = { title: 'Test', prompt: 'Exercise the API', mode: 'rw' };
  const split = await ok(client, 'job_split', {
    job: next.id,
    parts: [part, { ...part, base_ref: 'release' }],
  });
  assert.deepEqual(
    split.data.created.map((/** @type {Job} */ job) => job.baseRef),
    ['next', 'release']
  );
  const baseRef = 'a'.repeat(40);
  const pinned = await queue.enqueue({ ...source, baseRef }, actor);
  const refused = await call(client, 'job_create_followup', {
    from_job: pinned.id,
    ...part,
  });
  assert.match(refused.text, /E_INVALID.*is not known.*Name the base branch/);
});

it('lets a worker on a job branch spawn work from the same place', async t => {
  const d = await startTestDaemon({ modules: [createMcpModule()] });
  t.after(() => d.stop());
  const { id: project } = await createProject(d.services);
  const { queue, tokens, memories } = d.services;
  const baseRef = 'refs/heads/vespiary/j_0123456789abcdefghijkl';
  const job = await queue.enqueue(
    { project, title: 'Build', prompt: 'Develop', mode: 'rw', baseRef },
    { by: 'owner' }
  );
  const token = await tokens.create({
    label: 'worker',
    role: 'agent',
    scope: `job:${job.id}`,
  });
  const client = await connect(d.url, token.token);
  t.after(() => client.close());
  const lease = await queue.lease({ nodeId: d.daemon.ctx.nodeId });
  assert.equal(lease?.id, job.id);
  await queue.markRunning(job.id, lease.leaseToken);
  await memories.grant(token.id);
  const part = { title: 'Test', prompt: 'Exercise the API' };
  for (const kind of ['sub', 'followup']) {
    const spawned = await ok(client, 'job_spawn', { ...part, kind });
    assert.equal(spawned.data.created[0].baseRef, baseRef);
  }
  const named = await call(client, 'job_spawn', {
    ...part,
    kind: 'sub',
    base_ref: 'main',
  });
  assert.match(named.text, /base_ref/);
});

/**
 * A running job whose agent may start work.
 * @param {TestContext} t - The current test
 * @param {object} [input] - More of the job
 * @returns {Promise<{d: TestDaemon, job: Job, spawn: (fields: Record<string, unknown>) => ReturnType<typeof call>}>}
 */
const runningWorker = async (t, input = {}) => {
  const d = await startTestDaemon({ modules: [createMcpModule()] });
  t.after(() => d.stop());
  const { id: project } = await createProject(d.services);
  const { queue, tokens, memories, settings } = d.services;
  await settings.update('providers', { ollama: { enabled: true } });
  await settings.update('swarm', {
    fallbacks: ['claude:claude-sonnet-5-6', 'ollama:qwen3'],
    spawn: { requireApproval: false },
  });
  const job = await queue.enqueue(
    {
      project,
      title: 'Build',
      prompt: 'Develop',
      model: 'own-model',
      ...input,
    },
    { by: 'owner' }
  );
  const token = await tokens.create({
    label: 'worker',
    role: 'agent',
    scope: `job:${job.id}`,
  });
  const client = await connect(d.url, token.token);
  t.after(() => client.close());
  const lease = await queue.lease({ nodeId: d.daemon.ctx.nodeId });
  assert.equal(lease?.id, job.id);
  await queue.markRunning(job.id, lease.leaseToken);
  await memories.grant(token.id);
  /** @param {Record<string, unknown>} fields - What the request names
   * @returns {ReturnType<typeof call>} The answer */
  const spawn = fields =>
    call(client, 'job_spawn', {
      kind: 'sub',
      title: 'Test',
      prompt: 'Exercise the API',
      ...fields,
    });
  return { d, job, spawn };
};

it('keeps the sub-jobs of a local model job on that model', async t => {
  const { d, spawn } = await runningWorker(t, {
    provider: 'ollama',
    model: 'qwen3',
    mode: 'ro',
  });

  const cloud = await spawn({ provider: 'claude' });
  const own = await spawn({});
  const child = await d.services.jobs.get(own.data.created[0].id);

  assert.match(cloud.text, /E_FORBIDDEN.*Providers to use: ollama$/);
  assert.equal(child.provider, 'ollama');
  assert.equal(child.metadata.providerLocked, true);
});

it('lets a worker name a provider that swarm work may go to', async t => {
  const { d, job, spawn } = await runningWorker(t);
  /** @param {Record<string, unknown>} more - What the request names
   * @returns {Promise<Job>} The job it queued */
  const spawned = async more => {
    const res = await spawn(more);
    assert.ok(!res.isError, res.text);
    return d.services.jobs.get(res.data.created[0].id);
  };
  const own = await spawned({});
  assert.deepEqual([own.provider, own.model], [job.provider, 'own-model']);
  const other = await spawned({ provider: 'claude' });
  assert.deepEqual([other.provider, other.accountId], ['claude', null]);
  assert.notEqual(other.model, 'own-model');
  const local = await spawned({ provider: 'ollama', mode: 'ro', model: 'x' });
  assert.deepEqual([local.provider, local.mode], ['ollama', 'ro']);
  const writing = await spawn({ provider: 'ollama', model: 'x' });
  assert.match(writing.text, /E_FORBIDDEN.*only read-only/);
  const unlisted = await spawn({ provider: 'grok' });
  assert.match(unlisted.text, /E_FORBIDDEN.*Providers to use: codex, claude/);
});

it('keeps a pinned worker and its jobs on one provider', async t => {
  const { d, spawn } = await runningWorker(t, {
    metadata: { providerLocked: true },
  });
  const refused = await spawn({ provider: 'claude' });
  assert.match(refused.text, /E_FORBIDDEN.*Providers to use: codex$/);
  const res = await spawn({});
  const child = await d.services.jobs.get(res.data.created[0].id);
  assert.equal(child.metadata.providerLocked, true);
});

it('gives no way out of an account pin', async t => {
  const { d, job, spawn } = await runningWorker(t);
  const { id: account } = await d.services.accounts.create({
    provider: 'codex',
    label: 'team',
    authKind: 'api_key',
    secret: 'sk-made-up-123456',
  });
  await withStore(d, store =>
    store.run('UPDATE jobs SET account_id = ? WHERE id = ?', [account, job.id])
  );
  const refused = await spawn({ provider: 'claude' });
  assert.match(refused.text, /E_FORBIDDEN.*Providers to use: codex$/);
  const res = await spawn({});
  const child = await d.services.jobs.get(res.data.created[0].id);
  assert.equal(child.accountId, account);
});

it('makes spawned and queued jobs wait until other work has landed', async t => {
  const { d, root, client } = await orchestratorSpawn(t);
  const part = { title: 'Docs', prompt: 'Describe it', mode: 'ro' };
  const wait = { depends_on: [root.id], start_after: 'landed' };
  const split = await ok(client, 'job_split', {
    job: root.id,
    parts: [{ ...part, ...wait }],
  });
  const queued = await ok(client, 'queue_enqueue', {
    project: root.projectId,
    ...part,
    ...wait,
  });

  for (const id of [split.data.created[0].id, queued.data.job.id]) {
    const job = await d.services.jobs.get(id);
    assert.equal(job.metadata.startAfter, 'landed');
    const reason = await d.services.queue.landingWait(id);
    assert.equal(reason, '“Build” to land');
  }
});
