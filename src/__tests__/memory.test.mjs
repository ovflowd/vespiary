import assert from 'node:assert/strict';
import { it } from 'node:test';

import { cli } from '#cli/__tests__/fixtures/cli.mjs';
import { connect, ok } from '#mcp/__tests__/fixtures/client.mjs';
import { createMcpModule } from '#mcp/index.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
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
    payload: { ...note, action: 'create', status: 'active' },
  });
  assert.equal(response.statusCode, 200);
  const result = await cli(
    ['memory', 'create', JSON.stringify(note), '--json', '--url', d.url],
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
