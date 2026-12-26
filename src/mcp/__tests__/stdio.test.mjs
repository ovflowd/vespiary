import assert from 'node:assert/strict';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { after, before, describe, it } from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';

import { socketFetch } from '#core/socket-fetch.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { ok } from '#test/mcp-client.mjs';
import { createProject } from '#test/services.mjs';

import { ROLE_HEADER } from '../constants.mjs';
import { createMcpModule } from '../index.mjs';
import { serveStdio } from '../stdio.mjs';

/** @import { Transport } from '@modelcontextprotocol/sdk/shared/transport.js' */
/** @import { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js' */
/** @import { TestDaemon } from '#test/types.d.ts' */

/**
 * Runs the proxy over in-memory pipes and collects warnings for assertions.
 * @param {string} socket - Daemon socket or intentionally missing path
 * @param {string | null} role - Requested socket role
 * @returns {{ stdin: PassThrough; stdout: PassThrough; warnings: string[]; done: Promise<void>; }}
 */
const proxyStreams = (socket, role) => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  /** @type {string[]} */
  const warnings = [];
  const done = serveStdio({
    target: { kind: 'socket', socket },
    role,
    stdin,
    stdout,
    warn: text => {
      warnings.push(text);
    },
  });

  return { stdin, stdout, warnings, done };
};

/**
 * Starts the stdio proxy on in-memory streams and an MCP SDK client on
 * their other ends, as a desktop app that starts `vespiary mcp serve
 * --stdio` would.
 *
 * @param {TestDaemon} d - The daemon
 * @param {{ role?: string | null, elicit?: () => any }} [options] - The
 * role to ask for, and how the client answers confirmations
 * @returns {Promise<{ client: Client, warnings: string[], done: Promise<void>,
 * stdin: PassThrough }>} The client, the proxy's warnings and its end
 */
const startProxy = async (d, options = {}) => {
  const { stdin, stdout, warnings, done } = proxyStreams(
    d.socket,
    options.role ?? null
  );
  /** @type {Transport} */
  const transport = {
    async start() {
      createInterface({ input: stdout }).on('line', line => {
        transport.onmessage?.(/** @type {JSONRPCMessage} */ (JSON.parse(line)));
      });
    },
    async send(message) {
      stdin.write(`${JSON.stringify(message)}\n`);
    },
    async close() {
      stdin.end();
    },
  };
  const client = new Client(
    { name: 'Desktop', version: '2.0' },
    { capabilities: options.elicit ? { elicitation: { form: {} } } : {} }
  );

  if (options.elicit) {
    client.setRequestHandler(ElicitRequestSchema, options.elicit);
  }

  await client.connect(transport);

  return { client, warnings, done, stdin };
};

describe('vespiary mcp serve --stdio', () => {
  /** @type {TestDaemon} */
  let d;

  before(async () => {
    d = await startTestDaemon({ modules: [createMcpModule()] });
    await createProject(d.services, 'demo');
  });

  after(() => d.stop());

  it("relays to the daemon's socket as admin, or as a lower role it asks for", async () => {
    const asAdmin = await startProxy(d);
    const tools = await asAdmin.client.listTools();
    assert.ok(tools.tools.some(tool => tool.name === 'audit_list'));
    await asAdmin.client.close();
    await asAdmin.done;

    const asObserver = await startProxy(d, { role: 'observer' });
    const seen = await asObserver.client.listTools();
    const names = new Set(seen.tools.map(tool => tool.name));
    assert.ok(names.has('queue_list'));
    assert.ok(!names.has('queue_cancel'));
    await asObserver.client.close();
    await asObserver.done;
  });

  it('refuses a role the socket does not know', async () => {
    const response = await socketFetch(d.socket, '/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        [ROLE_HEADER]: 'orchestrator',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(response.status, 400);
    await response.body?.cancel();
  });

  it('passes confirmations through, and opens a new session when the daemon lost it', async () => {
    const proxy = await startProxy(d, {
      role: 'operator',
      elicit: () => ({ action: 'accept', content: { confirm: true } }),
    });
    const job = await d.services.queue.enqueue(
      { project: 'demo', title: 'stdio', prompt: 'p' },
      { by: 'test' }
    );
    const cancelled = await ok(proxy.client, 'queue_cancel', { id: job.id });
    assert.equal(cancelled.data.job.state, 'cancelled');
    const [session] = await d.services.audit.list({ action: 'mcp.session' });
    assert.ok(session);
    assert.equal(session.actor, 'cli:mcp');
    assert.deepEqual(/** @type {any} */ (session.data).client, {
      name: 'Desktop',
      version: '2.0',
    });

    const ended = await socketFetch(d.socket, '/mcp', {
      method: 'DELETE',
      headers: {
        'mcp-session-id': String(session.target),
        [ROLE_HEADER]: 'operator',
      },
    });
    assert.equal(ended.status, 200);
    await ended.body?.cancel();

    const status = await ok(proxy.client, 'get_status');
    assert.match(status.text, /No status published yet/);
    await proxy.client.close();
    await proxy.done;
  });

  it('answers requests it cannot relay with an error instead of hanging', async () => {
    const { stdin, stdout, warnings, done } = proxyStreams(
      `${d.home}/missing.sock`,
      null
    );
    const lines = createInterface({ input: stdout });
    stdin.end(
      `${JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/list' })}\n`
    );
    const next = await lines[Symbol.asyncIterator]().next();
    const answer = JSON.parse(String(next.value));
    assert.equal(answer.id, 7);
    assert.match(answer.error.message, /cannot reach the Vespiary daemon/);
    await done;
    assert.ok(warnings.length > 0);
  });
});
