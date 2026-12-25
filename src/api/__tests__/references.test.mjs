import assert from 'node:assert/strict';
import { it } from 'node:test';

import { SESSION_COOKIE_INSECURE } from '#api/constants.mjs';
import { buildApi } from '#test/in-process-api.mjs';
import { issueProvider } from '#test/issue-provider.mjs';

it('enqueues issue links and denies reference metadata outside the dashboard session scope', async () => {
  await using api = await buildApi({
    issueProvider: async project =>
      project.sourceKind === 'git' ? issueProvider(project) : null,
  });
  const { services, server } = api;
  const project = await services.projects.create({
    name: 'secret',
    sourceKind: 'git',
    source: 'https://github.com/acme/secret.git',
  });
  await services.projects.create({
    name: 'unrelated',
    sourceKind: 'path',
    source: '/srv/unrelated',
  });
  const reader = await services.people.create({
    name: 'Reader',
    roles: ['observer'],
    permissions: { actions: [], projects: ['unrelated'] },
  });
  await services.webSessions.addCredential({
    id: 'cred-reader',
    userLabel: 'Reader',
    personId: reader.id,
    publicKey: new Uint8Array([1]),
  });
  const session = await services.webSessions.create({
    credentialId: 'cred-reader',
    ttlMs: 300_000,
  });
  const cookie = `${SESSION_COOKIE_INSECURE}=${session.sessionId}`;
  const token = await services.tokens.create({
    label: 'test admin',
    role: 'admin',
  });
  const headers = { authorization: `Bearer ${token.token}` };
  const path = '/api/v1';
  const ref = 'https://github.com/acme/secret/issues/12';
  const queued = await server.app.inject({
    method: 'POST',
    url: `${path}/queue`,
    headers,
    payload: {
      project: project.id,
      title: 'Do work',
      prompt: 'Implement it',
      links: { issues: [ref] },
    },
  });
  assert.equal(queued.statusCode, 201, queued.body);
  const job = queued.json();
  assert.equal(job.links.issues[0].state, 'open');

  const url = `${path}/references/resolve?ref=${encodeURIComponent(ref)}`;
  const blocked = await server.app.inject({
    method: 'GET',
    url,
    headers: { cookie },
  });
  assert.equal(blocked.statusCode, 200, blocked.body);
  assert.deepEqual(blocked.json(), { item: null });
  const allowed = await server.app.inject({ method: 'GET', url, headers });
  assert.equal(allowed.json().item.labels[0], 'bug');
  assert.equal(allowed.headers['cache-control'], 'private, no-store');

  const ranked = await server.app.inject({
    method: 'GET',
    url: `${path}/references/search?q=&project=${project.id}`,
    headers,
  });
  assert.deepEqual(
    ranked.json().items.map((/** @type {any} */ item) => item.key),
    ['12', '1']
  );
});

it('denies issue tools to an agent and rejects writes when the project grant is off', async () => {
  await using api = await buildApi({
    issueProvider: async project =>
      project.sourceKind === 'git' ? issueProvider(project) : null,
  });
  const { services, server } = api;
  await services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: 'https://github.com/acme/demo.git',
  });
  const worker = await services.tokens.create({
    label: 'worker',
    role: 'agent',
    scope: 'job:j_test',
  });
  const admin = await services.tokens.create({
    label: 'admin',
    role: 'admin',
  });

  /**
   * Send a stateless MCP call with an explicit authenticated role.
   * @param {string} token - Fixture token
   * @param {string} name - MCP tool
   * @param {object} args - Tool arguments
   */
  const invoke = async (token, name, args) => {
    const response = await server.app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-11-25',
      },
      payload: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      },
    });
    return response.body;
  };
  const denied = await invoke(worker.token, 'issue_lookup', {
    project: 'demo',
    ref: '#12',
  });
  assert.match(denied, /not allowed|not found|forbidden|E_FORBIDDEN/i);
  const guarded = await invoke(admin.token, 'issue_update', {
    project: 'demo',
    number: '12',
    patch: { state: 'closed' },
  });
  assert.match(guarded, /Issue writes are disabled/);
});
