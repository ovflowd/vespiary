import assert from 'node:assert/strict';
import { mkdtempDisposable } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import { VERSION } from '#core/version.mjs';
import { startTestDaemon } from '#test/daemon.mjs';

import { createProvidersModule } from '../../index.mjs';
import { privateOrchestrator } from '../mcp.mjs';

const route = '/api/v1/providers/copilot/conform';

it('requires admin and rejects ambiguous live requests', async () => {
  await using daemon = await startTestDaemon({
    modules: [createProvidersModule()],
  });
  const { token } = await daemon.services.tokens.create({
    label: 'reader',
    role: 'observer',
  });
  const response = await daemon.httpFetch(route, {
    token,
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(response.status, 403);
  for (const body of [
    { live: 'false' },
    { role: 'reader' },
    { cli: 'other' },
  ]) {
    const invalid = await daemon.adminFetch(route, { method: 'POST', body });
    assert.equal(invalid.status, 400);
  }
});

it('keeps failures and offline results separate without touching the daemon board or requests', async () => {
  await using daemon = await startTestDaemon({
    modules: [createProvidersModule()],
  });
  const updated = await daemon.adminFetch('/api/v1/settings/providers', {
    method: 'PATCH',
    body: { copilot: { command: '/nonexistent/private-value' } },
  });
  assert.equal(updated.status, 200);
  const { services } = daemon;
  const board = await services.board.set('keep', { by: 'main' });
  const request = await services.requests.post({
    source: 'cli',
    fromLabel: 'test',
    text: 'original',
  });
  for (const live of [true, false]) {
    const response = await daemon.adminFetch(route, {
      method: 'POST',
      body: { live, role: 'orchestrator' },
    });
    assert.equal(response.status, 200);
    const { results } = await response.json();
    assert.equal(results.length, 1);
    assert.equal(results[0].ok, !live, results[0].reason);
    assert.equal(results[0].version, VERSION);
    assert.ok(results[0].node && Date.parse(results[0].date));
    assert.doesNotMatch(JSON.stringify(results), /private-value/);
  }
  const status = await daemon.adminFetch('/api/v1/providers/copilot');
  const body = await status.json();
  assert.equal(body.conformance.offline.orchestrator.ok, true);
  assert.match(body.roles.orchestrator, /Install the CLI/);
  assert.equal(body.capabilities.orchestrator, false);
  assert.equal(body.roles.swarm, null);
  const after = await services.board.get();
  const original = await services.requests.get(request.id);
  assert.deepEqual(after, board);
  assert.deepEqual(original, request);
});

it('requires a private bearer and verifies only successful acceptance calls with the exact text', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'acceptance-'));
  await using session = await privateOrchestrator(dir.path, 'copilot', true);
  const { mcp, calls } = session;
  const denied = await fetch(mcp.url, {
    method: 'POST',
    headers: {
      authorization: 'Bearer invalid',
      'content-type': 'application/json',
    },
    body: '{}',
  });
  assert.equal(denied.status, 401);
  const client = new Client({ name: 'test', version: '1' });
  const transport = new StreamableHTTPClientTransport(new URL(mcp.url), {
    requestInit: { headers: { authorization: `Bearer ${mcp.token}` } },
  });
  await client.connect(transport);
  try {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(t => t.name).toSorted(), [
      'list_requests',
      'set_status',
    ]);
    await client.callTool({ name: 'set_status', arguments: { text: 'wrong' } });
    assert.equal(calls.size, 0);
    await client.callTool({ name: 'list_requests', arguments: {} });
    await client.callTool({
      name: 'set_status',
      arguments: { text: 'conformance ok' },
    });
    assert.deepEqual([...calls], ['list_requests', 'set_status']);
  } finally {
    await client.close();
  }
});
