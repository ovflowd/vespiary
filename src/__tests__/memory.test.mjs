import assert from 'node:assert/strict';
import { it } from 'node:test';

import { cli } from '#cli/__tests__/fixtures/cli.mjs';
import { createMcpModule } from '#mcp/index.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { connect, ok } from '#test/mcp-client.mjs';
import { createProject } from '#test/services.mjs';

it('requires approval for job proposals through REST, CLI and MCP', async t => {
  const d = await startTestDaemon({ modules: [createMcpModule()] });
  t.after(() => d.stop());
  const project = await createProject(d.services);
  const job = await d.services.queue.enqueue(
    { project: project.id, title: 'Build', prompt: 'Build' },
    { by: 'cli' }
  );
  const { token } = await d.services.tokens.create({
    label: 'worker',
    role: 'agent',
    scope: `job:${job.id}`,
  });
  const worker = await connect(d.url, token);
  t.after(() => worker.close());
  const note = {
    scope: 'project',
    projectId: project.id,
    title: 'Build',
    body: 'Use fixtures',
  };
  const response = await d.daemon.server.app.inject({
    method: 'POST',
    url: '/api/v1/memories',
    headers: { authorization: `Bearer ${token}` },
    payload: { ...note, title: 'REST', action: 'create', status: 'active' },
  });
  assert.equal(response.statusCode, 200);
  const result = await cli(
    [
      'memory',
      'create',
      JSON.stringify({ ...note, title: 'CLI' }),
      '--json',
      '--url',
      d.url,
    ],
    { env: { VESPIARY_TOKEN: token } }
  );
  assert.equal(result.code, 0, result.stderr);
  await ok(worker, 'memory_add', note);
  const found = await ok(worker, 'memory_search', { projectId: project.id });
  assert.deepEqual(
    JSON.parse(found.text).items.map(
      (/** @type {{status:string}} */ item) => item.status
    ),
    ['pending', 'pending', 'pending']
  );
});

it('takes a suggestion from its job to review, history and restore', async t => {
  const d = await startTestDaemon({ modules: [createMcpModule()] });
  t.after(() => d.stop());
  const project = await createProject(d.services);
  const job = await d.services.queue.enqueue(
    { project: project.id, title: 'Build', prompt: 'Build' },
    { by: 'cli' }
  );
  const agent = await d.services.tokens.create({
    label: 'worker',
    role: 'agent',
    scope: `job:${job.id}`,
  });
  const owner = await d.services.tokens.create({ label: 'me', role: 'admin' });
  const worker = await connect(d.url, agent.token);
  t.after(() => worker.close());
  /** @returns {Promise<number>} The number beside Memory in the sidebar */
  const waiting = async () => {
    const response = await d.adminFetch('/api/v1/status');
    /** @type {any} */
    const status = await response.json();
    return status.memories.pending;
  };
  /**
   * @param {string} action
   * @param {Record<string,unknown>} [q]
   * @returns {Promise<{items: {id: string, projectId: string, sourceJobId:
   * string, revision: string, body: string, status: string}[], versions: {body:
   * string, version: number}[]}>}
   */
  const memory = async (action, q = {}) => {
    const args = ['memory', action, JSON.stringify(q), '--json'];
    const result = await cli([...args, '--url', d.url], {
      env: { VESPIARY_TOKEN: owner.token },
    });
    assert.equal(result.code, 0, result.stderr);
    return JSON.parse(result.stdout);
  };

  await ok(worker, 'memory_add', {
    scope: 'project',
    title: 'Build',
    body: 'Use fixtures',
  });
  const before = await waiting();
  assert.equal(before, 1);
  const { items } = await memory('list', { status: 'pending' });
  const [{ id, projectId, sourceJobId, revision }] = items;
  assert.equal(projectId, project.id);
  assert.equal(sourceJobId, job.id);
  await memory('approve', { id, revision });
  const after = await waiting();
  assert.equal(after, 0);

  await memory('update', { id, body: 'Use the shared fixtures' });
  const { versions } = await memory('history', { id });
  assert.deepEqual(
    versions.map((/** @type {{body:string}} */ entry) => entry.body),
    ['Use fixtures']
  );
  await memory('restore', { id, version: versions[0].version });
  const restored = await memory('list', { id });
  assert.equal(restored.items[0].body, 'Use fixtures');
  assert.equal(restored.items[0].status, 'active');

  await memory('import', {
    scope: 'shared',
    files: [
      {
        name: 'notes.md',
        text: '# Tests\nUse local tests.\n# Logs\nCheck the build output.',
      },
    ],
  });
  const pending = await memory('list', { status: 'pending' });
  const reviews = pending.items.map(item => ({
    id: item.id,
    revision: item.revision,
  }));
  assert.equal(reviews.length, 2);
  await memory('approve', { reviews });
  const remaining = await waiting();
  assert.equal(remaining, 0);
});
