import assert from 'node:assert/strict';
import { it } from 'node:test';

import { cli } from '#cli/__tests__/fixtures/cli.mjs';
import { connect, ok } from '#mcp/__tests__/fixtures/client.mjs';
import { createMcpModule } from '#mcp/index.mjs';
import { startTestDaemon } from '#test/daemon.mjs';

import { createOrchestratorModule } from '../index.mjs';
import { createFakeProvider, createFakeTmux } from './fixtures/fakes.mjs';

it('runs the doctor through the CLI and accepts liveness only from its own MCP scope', async () => {
  const tmux = createFakeTmux();
  const provider = createFakeProvider();
  const module = createOrchestratorModule({
    tmux,
    getProvider: () => provider,
    tickMs: 0,
  });
  const d = await startTestDaemon({ modules: [module, createMcpModule()] });
  const env = { VESPIARY_HOME: d.home };
  try {
    const args = ['orchestrator', 'doctor'];
    const preview = await cli(args, { env });
    assert.equal(preview.code, 0, preview.stderr);
    assert.match(preview.stdout, /tmux-missing/);
    assert.match(preview.stdout, /Would do: restart/);
    assert.equal(tmux.sessions.length, 0);
    const applied = await cli([...args, '--fix', '--json'], { env });
    assert.equal(applied.code, 0, applied.stderr);
    assert.equal(applied.json().lastAction.outcome, 'started');
    assert.equal(tmux.sessions.length, 1);
    const { token } = await d.services.tokens.create({
      label: 'orchestrator:test',
      scope: 'orchestrator:test',
      role: 'orchestrator',
    });
    const client = await connect(d.url, token);
    try {
      await ok(client, 'list_requests');
      const peer = await d.services.kv.get('orchestrator:test', 'lastToolAt');
      assert.ok(peer);
      const main = await d.services.kv.get('orchestrator', 'lastToolAt');
      assert.equal(main, undefined);
      for (const method of ['GET', 'POST']) {
        const response = await d.httpFetch(
          '/api/v1/orchestrators/main/doctor',
          { method, token }
        );
        assert.equal(response.status, 403);
      }
    } finally {
      await client.close();
    }
  } finally {
    await d.stop();
  }
});
