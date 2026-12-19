import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createProvidersModule } from '#providers/index.mjs';
import { startTestDaemon } from '#test/daemon.mjs';

import { cli } from './fixtures/cli.mjs';

it('records offline conformance on the answering node without live verification', async () => {
  await using d = await startTestDaemon({ modules: [createProvidersModule()] });
  const env = { VESPIARY_SOCKET: d.socket };
  const result = await cli(
    ['providers', 'conform', '--role', 'orchestrator', 'copilot', '--json'],
    { env }
  );
  assert.equal(result.code, 0, result.stderr);
  const body = result.json();
  assert.equal(body.length, 1);
  assert.equal(body[0].ok, true, body[0].reason);
  assert.equal(body[0].node, d.daemon.ctx.nodeId);
  const show = await cli(['providers', 'show', 'copilot', '--json'], { env });
  assert.equal(show.code, 0, show.stderr);
  const provider = show.json();
  assert.deepEqual(provider.conformance.offline.orchestrator, body[0]);
  assert.deepEqual(provider.conformance.live, {});
});

it('switches Copilot to headless and explains why', async () => {
  await using d = await startTestDaemon({ modules: [createProvidersModule()] });
  const result = await cli(['orchestrator', 'use', 'copilot'], {
    env: { VESPIARY_SOCKET: d.socket },
  });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /one turn per wake/);
  const settings = await d.services.settings.get('orchestrator');
  assert.equal(settings.mode, 'headless');
});
