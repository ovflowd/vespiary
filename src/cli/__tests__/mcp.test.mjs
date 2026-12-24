import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { createMcpModule } from '#mcp/index.mjs';
import { startTestDaemon } from '#test/daemon.mjs';

import { cli } from './fixtures/cli.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */

describe('vespiary mcp', () => {
  /** @type {TestDaemon} */
  let d;
  /** @type {Record<string, string>} */
  let env;

  before(async () => {
    d = await startTestDaemon({ modules: [createMcpModule()] });
    env = { VESPIARY_SOCKET: d.socket };
  });

  after(() => d.stop());

  it('lists the tools of a role as that role sees them, with their input schemas', async () => {
    const result = await cli(['mcp', 'tools', '--role', 'operator', '--json']);
    assert.equal(result.code, 0, result.stderr);
    /** @type {Map<string, any>} */
    const tools = new Map(
      result.json().tools.map((/** @type {any} */ tool) => [tool.name, tool])
    );
    assert.ok(tools.has('approval_cancel'));
    assert.ok(!tools.has('approval_deny'));
    assert.ok(!tools.has('set_status'));
    const cancel = tools.get('queue_cancel');
    assert.equal(cancel.inputSchema.type, 'object');
    assert.deepEqual(cancel.inputSchema.required, ['id']);
    assert.equal(cancel.inputSchema.properties.reason.maxLength, 500);
    assert.ok('approval_ref' in cancel.inputSchema.properties);

    const orchestrator = await cli([
      'mcp',
      'tools',
      '--role',
      'orchestrator',
      '--json',
    ]);
    const theirs = orchestrator
      .json()
      .tools.find((/** @type {any} */ tool) => tool.name === 'queue_cancel');
    assert.deepEqual(Object.keys(theirs.inputSchema.properties), [
      'id',
      'reason',
    ]);
    assert.doesNotMatch(theirs.description, /approval_ref/);
  });

  it('serves MCP on stdio until stdin ends, answering what was asked', async () => {
    const messages = [
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'pipe', version: '1' },
        },
      },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    ];
    const result = await cli(
      ['mcp', 'serve', '--stdio', '--role', 'observer'],
      {
        env,
        stdin: messages.map(message => `${JSON.stringify(message)}\n`).join(''),
      }
    );
    assert.equal(result.code, 0, result.stderr);
    const answers = result.stdout
      .trim()
      .split('\n')
      .map(line => JSON.parse(line));
    const list = answers.find(answer => answer.id === 2);
    const names = new Set(
      list.result.tools.map((/** @type {any} */ tool) => tool.name)
    );
    assert.ok(names.has('jobs_list'));
    assert.ok(!names.has('queue_cancel'));
  });

  it('serves as an operator over the socket unless asked for another role', async () => {
    const messages = [
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'pipe', version: '1' },
        },
      },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    ];
    const result = await cli(['mcp', 'serve', '--stdio'], {
      env,
      stdin: messages.map(message => `${JSON.stringify(message)}\n`).join(''),
    });
    assert.equal(result.code, 0, result.stderr);
    const list = result.stdout
      .trim()
      .split('\n')
      .map(line => JSON.parse(line))
      .find(answer => answer.id === 2);
    const names = new Set(
      list.result.tools.map((/** @type {any} */ tool) => tool.name)
    );
    assert.ok(names.has('queue_cancel'));
    assert.ok(!names.has('audit_list'), 'admin only when asked for');
  });

  it('refuses serve without --stdio, and --role with --url', async () => {
    const plain = await cli(['mcp', 'serve'], { env });
    assert.notEqual(plain.code, 0);
    assert.match(plain.stderr, /pass --stdio/);
    const remote = await cli(
      ['mcp', 'serve', '--stdio', '--role', 'observer', '--url', d.url],
      { env: { VESPIARY_TOKEN: 'x' } }
    );
    assert.notEqual(remote.code, 0);
    assert.match(remote.stderr, /token's role applies/);
  });

  it('lists and removes OAuth clients', async () => {
    const registered = await d.httpFetch('/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Listed',
        redirect_uris: ['http://localhost:1/cb'],
        token_endpoint_auth_method: 'none',
      }),
    });
    const { client_id: id } = await registered.json();
    const listed = await cli(['mcp', 'clients', 'ls', '--json'], { env });
    assert.equal(listed.code, 0, listed.stderr);
    assert.equal(listed.json().clients[0].name, 'Listed');
    const table = await cli(['mcp', 'clients', 'ls'], { env });
    assert.match(table.stdout, /Listed/);

    const unconfirmed = await cli(['mcp', 'clients', 'rm', id], { env });
    assert.notEqual(unconfirmed.code, 0);
    const removed = await cli(['mcp', 'clients', 'rm', id, '--yes'], { env });
    assert.equal(removed.code, 0, removed.stderr);
    const empty = await cli(['mcp', 'clients', 'ls'], { env });
    assert.match(empty.stdout, /no MCP client signed in with OAuth/);
  });
});
