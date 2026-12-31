/** @import {z} from 'zod' */
/** @import { TokenRole, NodeInfo } from '#services/models.d.ts' */
/** @import { PrimaryInfo } from '../../types.d.ts' */
/** @import { ToolResult } from '#mcp/types.d.ts' */
/** @import { VespiaryEvent } from '#core/types.d.ts' */

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { WebSocket, WebSocketServer } from 'ws';

import { createNodeToken } from '#cluster/__tests__/node-token.mjs';
import { invalid, unavailable } from '#core/errors.mjs';
import { createLogger } from '#core/logger.mjs';
import { VERSION } from '#core/version.mjs';
import { MAX_OUTPUT_CHARS } from '#mcp/constants.mjs';
import { jobTools } from '#mcp/tools/jobs.mjs';
import { TEST_TUNNEL_PING_MS } from '#test/constants.mjs';
import { refusedUpgrade, startTestDaemon } from '#test/daemon.mjs';
import { createProject } from '#test/services.mjs';
import { waitUntil } from '#test/wait.mjs';

import { TUNNEL_OPS_FEATURE, TUNNEL_PATH } from '../../constants.mjs';
import { createClusterModule } from '../../index.mjs';
import { jobFileSource } from '../../job-files.mjs';
import { getQueue } from '../../queue.mjs';
import { createRemoteQueueClient } from '../../remote-queue.mjs';
import { primaryTakesOps } from '../../satellite.mjs';
import { createTunnelClient } from '../client.mjs';
import { tunnelUrl } from '../connect.mjs';
import { getTunnelHub } from '../hub.mjs';
import {
  nodeFrame,
  OP_PARAMS,
  parseFrame,
  primaryFrame,
} from '../protocol.mjs';

/** @import { AddressInfo } from 'node:net' */
/** @import { TestDaemon } from '#test/types.d.ts' */
/** @import { TunnelHub } from '../../types.d.ts' */

const silent = createLogger({ level: 'silent' });

/**
 * Opens a raw WebSocket to the primary's tunnel path and resolves with the
 * socket once open, or with the HTTP status it was refused with.
 *
 * @param {string} url
 * @param {Record<string, string>} headers
 * @returns {Promise<{ ws: WebSocket } | { status: number }>}
 */
const rawTunnel = (url, headers) =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    ws.on('open', () => resolve({ ws }));
    ws.on('unexpected-response', (_request, response) => {
      resolve({ status: response.statusCode ?? 0 });
      response.resume();
      ws.terminate();
    });
    ws.on('error', reject);
  });

/**
 * @param {WebSocket} ws
 * @returns {Promise<number>}
 */
const closeCode = async ws => {
  const [code] = await once(ws, 'close');
  return code;
};

/**
 * Parses a node request frame for a method and path.
 *
 * @param {string} method
 * @param {string} path
 * @returns {z.output<typeof nodeFrame>|null} Valid frame or null
 */
const request = (method, path) =>
  parseFrame(
    nodeFrame,
    JSON.stringify({ type: 'request', id: 1, method, path }),
    false
  );

describe('tunnel protocol', () => {
  it('accepts only the satellite API calls and known ops', () => {
    assert.ok(request('POST', '/cluster/lease'));
    assert.ok(request('GET', '/cluster/leased'));
    assert.ok(request('POST', '/cluster/updates'), 'the updates sync');
    assert.equal(request('GET', '/cluster/updates'), null);
    assert.ok(request('POST', '/cluster/git/grant'));
    assert.ok(request('POST', '/cluster/git/release'));
    assert.equal(request('GET', '/status'), null, 'no generic forwarding');
    assert.equal(request('POST', '/cluster/leased'), null);
    assert.equal(request('GET', '/cluster/../secrets'), null);
    assert.equal(parseFrame(nodeFrame, Buffer.from('{}'), true), null);
    assert.equal(parseFrame(nodeFrame, 'not json', false), null);
    assert.equal(
      parseFrame(
        primaryFrame,
        JSON.stringify({ type: 'call', id: 1, op: 'exec', params: {} }),
        false
      ),
      null,
      'the primary cannot ask a node to run anything'
    );
    assert.equal(
      OP_PARAMS.logs.safeParse({ jobId: '../../etc', kind: 'output' }).success,
      false
    );
    assert.equal(
      OP_PARAMS.logs.safeParse({
        jobId: 'j_1',
        kind: 'output',
        tail: 5,
        offset: 0,
      }).success,
      false
    );
  });

  it('keeps the ops a hello names that it knows, and refuses no node for a longer list', () => {
    const hello = parseFrame(
      nodeFrame,
      JSON.stringify({
        type: 'hello',
        session: 'session-from-the-future',
        version: '9.0.0',
        ops: [
          'health',
          'janitor.run',
          'x'.repeat(200),
          ...Array.from({ length: 100 }, (_, n) => `future.op${n}`),
        ],
      }),
      false
    );
    assert.ok(hello && hello.type === 'hello');
    assert.deepEqual(hello.ops, ['health', 'janitor.run']);
  });

  it('builds the tunnel URL under the primary prefix', () => {
    assert.equal(
      tunnelUrl('https://vespiary.example.com/base/'),
      `wss://vespiary.example.com/base${TUNNEL_PATH}`
    );
    assert.equal(
      tunnelUrl('http://127.0.0.1:7700'),
      `ws://127.0.0.1:7700${TUNNEL_PATH}`
    );
  });
});

describe('node tunnel', () => {
  /** @type {TestDaemon} */
  let primary;
  /** @type {TunnelHub} */
  let hub;

  before(async () => {
    primary = await startTestDaemon({
      modules: [
        createClusterModule({
          tunnel: { pingMs: TEST_TUNNEL_PING_MS, graceMs: 5_000 },
        }),
      ],
    });
    await createProject(primary.services, 'demo');
    hub = /** @type {TunnelHub} */ (getTunnelHub(primary.daemon.ctx));
  });

  after(async () => {
    await primary.stop();
  });

  /**
   * @param {string} label - Token label
   * @returns {Promise<{ id: string; token: string; role: TokenRole; label: string; expiresAt: number | null; }>}
   */
  const nodeToken = label => createNodeToken(primary, label);

  /**
   * @param {string} token
   * @param {string} nodeId
   * @returns {Promise<{ node: NodeInfo; primary: PrimaryInfo; }>}
   */
  const joinAs = (token, nodeId) =>
    createRemoteQueueClient({ primaryUrl: primary.url, token }).join({
      nodeId,
      name: nodeId,
      labels: [],
      capacity: 1,
      version: VERSION,
    });

  it('carries a satellite daemon both ways with no inbound port on the node', async t => {
    const { token } = await nodeToken('tunnel-sat');
    await using satellite = await startTestDaemon({
      env: {
        VESPIARY_CLUSTER_MODE: 'satellite',
        VESPIARY_PRIMARY_URL: primary.url,
        VESPIARY_NODE_TOKEN: token,
        VESPIARY_NODE_NAME: 'behind-nat',
      },
      modules: [
        createClusterModule({ satellite: { intervalMs: 50, retryMinMs: 50 } }),
      ],
    });
    const nodeId = satellite.daemon.ctx.nodeId;
    const queue = /** @type {any} */ (getQueue(satellite.daemon.ctx));
    await waitUntil(() => hub.connected(nodeId) && queue.tunnel.connected(), {
      what: 'both ends of the tunnel',
    });

    const status = await primary.adminFetch('/api/v1/cluster/status');
    const view = await status.json();
    const row = view.nodes.find(
      (/** @type {any} */ node) => node.id === nodeId
    );
    assert.equal(row.tunnel.connected, true);
    assert.equal(row.tunnel.version, VERSION);

    const live = await primary.adminFetch(`/api/v1/nodes/${nodeId}/live`);
    assert.equal(live.status, 200);
    const body = await live.json();
    assert.equal(body.via, 'tunnel');
    assert.equal(body.health.ok, true);
    assert.equal(body.status.name, 'behind-nat');
    assert.deepEqual(body.status.capabilities, ['agents']);

    const own = await satellite.adminFetch('/api/v1/cluster/tunnel');
    assert.equal(own.status, 200);
    const ownView = await own.json();
    assert.equal(ownView.transport, 'tunnel');
    assert.equal(ownView.state, 'connected');
    const held = await satellite.adminFetch(`/api/v1/nodes/${nodeId}/tunnel`);
    assert.equal(held.status, 503, 'a satellite holds no tunnels');

    assert.equal(queue.tunnel.connected(), true);
    const queued = await primary.services.queue.enqueue(
      { project: 'demo', title: 'over the tunnel', prompt: 'p' },
      { by: 'test' }
    );
    t.after(() => primary.services.queue.cancel(queued.id, { by: 'test' }));
    const leased = await queue.lease({ nodeId, capacity: 1 });
    assert.equal(leased?.id, queued.id);
    assert.equal(leased?.leaseNode, nodeId);
    assert.equal(
      leased?.agent.mcpUrl,
      `${primary.url}/mcp`,
      'the MCP URL is the host the node reached, not the inject default'
    );

    const files = satellite.daemon.ctx.paths.job(queued.id);
    await mkdir(files.dir, { recursive: true });
    await writeFile(files.output, '{"line":1}\n{"line":2}\n');
    const output = await primary.adminFetch(
      `/api/v1/jobs/${queued.id}/output?tail=1`
    );
    assert.equal(output.status, 200);
    const tailed = await output.text();
    assert.equal(tailed, '{"line":2}\n');

    const source = await jobFileSource(primary.daemon.ctx, queued.id, 'output');
    assert.equal(source.remote, nodeId);
    const latest = await source.tail(1, false, Number.MAX_SAFE_INTEGER);
    assert.equal(latest.text, tailed);
    assert.ok(latest.next);
    const previous = await source.tail(1, false, latest.next);
    assert.equal(previous.text, '{"line":1}\n');
    assert.equal(previous.next, 0);
    const long = `${'é'.repeat(MAX_OUTPUT_CHARS)}\n`;
    await writeFile(files.output, `first\n${long}`);
    /**
     * @param {Record<string, unknown>} args - Which part of the output
     * @returns {Promise<ToolResult> | undefined}
     */
    const jobOutput = args =>
      jobTools
        .find(tool => tool.name === 'job_output')
        ?.run(
          { id: queued.id, tail: 100, ...args },
          /** @type {any} */ ({
            ctx: primary.daemon.ctx,
            services: primary.services,
            auth: { role: 'observer' },
          })
        );
    const short = await jobOutput({ tail: 1 });
    const [mark, kept] = String(short?.text).split(' … ');
    assert.match(String(mark), /^\(cut, \d+ characters before\)$/);
    assert.ok(long.endsWith(String(kept)));
    assert.ok(String(short?.text).length <= MAX_OUTPUT_CHARS);
    let stitched = '';
    let next = Number.MAX_SAFE_INTEGER;
    while (next) {
      const page = await jobOutput({ before: next });
      stitched = `${page?.text}${stitched}`;
      next = Number(page?.data.next);
    }
    assert.equal(stitched, `first\n${long}`);
    await writeFile(files.output, '{"line":1}\n{"line":2}\n');

    const original = hub.call;
    try {
      hub.call = () => Promise.reject(unavailable('no answer'));
      const silence = await jobOutput({});
      assert.match(silence?.text ?? '', /node .+ ran the job and keeps it/);
      hub.call = (id, op, params, options) => {
        if (op === 'logs' && params && 'before' in params) {
          return Promise.reject(invalid('unknown parameter before'));
        }
        return original(id, op, params, options);
      };
      const legacy = await source.tail(1, false, Number.MAX_SAFE_INTEGER);
      assert.equal(legacy.text, tailed);
      assert.equal(legacy.olderUnavailable, true);
      const older = await source.tail(1, false, 10);
      assert.equal(older.text, '');
    } finally {
      hub.call = original;
    }
    const all = await source.tail(0);
    await writeFile(files.output, '{"line":1}\n{"line":2}\n{"line":3}\n');
    const appended = await source.from(all.size ?? 0);
    assert.equal(appended.text, '{"line":3}\n');

    await writeFile(files.output, '{"line":');
    const partial = await source.tail(1, true);
    assert.equal(partial.text, '{"line":');
    await writeFile(files.output, '{"line":4}');
    const final = await source.from(partial.size ?? 0, true);
    assert.equal(final.text, '4}');

    await assert.rejects(
      hub.call(nodeId, 'logs', { jobId: 'j_neverran', kind: 'log' }),
      /**
       * @param {any} error
       * @returns {boolean}
       */ error => error.code === 'E_NOT_FOUND'
    );
  });
  it('reads and follows all three logs over a pre-follow tunnel', async t => {
    const nodeId = 'n_legacy';
    const { token } = await nodeToken('legacy');
    await joinAs(token, nodeId);
    const options = { primaryUrl: primary.url, token };
    const tunnel = createTunnelClient(options);
    t.after(() => tunnel.stop());
    tunnel.start({
      nodeId,
      log: silent,
      handlers: {
        health: async () => ({}),
        status: async () => ({}),
        logs: async params => {
          if ('follow' in params || 'final' in params) {
            throw invalid('bad logs parameters');
          }
          const { kind, offset } = params;
          if (offset === undefined) {
            return { text: `${kind} start\n`, size: 10 };
          }
          return { text: offset === 10 ? `${kind} end\n` : '', offset: 20 };
        },
      },
    });
    await waitUntil(() => hub.connected(nodeId), { what: 'legacy tunnel' });
    const queued = await primary.services.queue.enqueue(
      { project: 'demo', title: 'legacy logs', prompt: 'p' },
      { by: 'test' }
    );
    const client = createRemoteQueueClient(options);
    const job = await client.lease({ nodeId, capacity: 1 });
    assert.ok(job && job.id === queued.id);
    await client.markRunning(job.id, job.leaseToken);
    await client.complete(job.id, job.leaseToken);
    for (const kind of ['output', 'log', 'setup']) {
      const url = `/api/v1/jobs/${job.id}/${kind}`;
      const plain = await primary.adminFetch(url);
      const text = await plain.text();
      assert.equal(text, `${kind} start\n`);
      const live = await primary.adminFetch(`${url}?follow=1`);
      assert.equal(live.status, 200);
      const stream = await live.text();
      assert.ok(stream.includes(`${kind} start`));
      assert.ok(stream.includes(`${kind} end`));
      assert.match(stream, /event: end/u);
    }
  });

  it('refuses tunnels that are not a joined node token for its own node', async () => {
    const url = tunnelUrl(primary.url);
    const anonymous = await rawTunnel(`${url}?client=node`, {});
    assert.deepEqual(anonymous, { status: 401 });

    const admin = await primary.services.tokens.create({
      label: 'admin',
      role: 'admin',
    });
    const asAdmin = await rawTunnel(url, {
      authorization: `Bearer ${admin.token}`,
      'x-vespiary-node': 'n_x',
    });
    assert.deepEqual(asAdmin, { status: 403 });

    const unbound = await nodeToken('unbound');
    const notJoined = await rawTunnel(url, {
      authorization: `Bearer ${unbound.token}`,
      'x-vespiary-node': 'n_unbound',
    });
    assert.deepEqual(notJoined, { status: 403 });

    const bound = await nodeToken('bound');
    await joinAs(bound.token, 'n_boundone');
    const other = await nodeToken('other');
    await joinAs(other.token, 'n_othernode');
    const spoofed = await rawTunnel(url, {
      authorization: `Bearer ${bound.token}`,
      'x-vespiary-node': 'n_othernode',
    });
    assert.deepEqual(spoofed, { status: 403 }, 'no tunnel for another node');

    const elsewhere = await rawTunnel(
      `${primary.url.replace('http', 'ws')}/mcp`,
      {
        authorization: `Bearer ${bound.token}`,
      }
    );
    assert.deepEqual(elsewhere, { status: 404 }, 'no other upgrades');
  });

  it('drops a refused connection its client leaves open', async () => {
    const status = await refusedUpgrade(primary, TUNNEL_PATH);
    assert.equal(status, 401);
  });

  it('rejects absolute and malformed upgrade targets before authentication', async () => {
    for (const path of [`${primary.url}${TUNNEL_PATH}`, '//[']) {
      const upgrade = httpRequest(primary.url, {
        path,
        headers: { connection: 'Upgrade', upgrade: 'websocket' },
      });
      const answer = once(upgrade, 'response');
      upgrade.end();
      const [response] = await answer;
      response.resume();
      assert.equal(response.statusCode, 404);
    }
  });

  it('takes no error from a client that is gone before its upgrade is refused', async t => {
    const { hostname, port } = new URL(primary.url);
    /** @type {string[]} */
    const uncaught = [];
    /**
     * Keeps an error nobody handled, which would end the daemon.
     *
     * @param {Error} error - The error
     * @returns {void}
     */
    const onUncaught = error => {
      uncaught.push(error.message);
    };
    process.on('uncaughtExceptionMonitor', onUncaught);
    t.after(() => process.off('uncaughtExceptionMonitor', onUncaught));

    for (const path of ['/elsewhere', '//']) {
      for (let i = 0; i < 150; i += 1) {
        const client = connect(Number(port), hostname);
        client.on('error', () => {});
        await once(client, 'connect');
        client.write(
          `GET ${path} HTTP/1.1\r\nHost: primary\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`
        );
        client.resetAndDestroy();
        await setImmediate();
      }
    }

    const health = await primary.httpFetch('/healthz');
    assert.equal(health.status, 200);
    assert.deepEqual(uncaught, []);
  });

  it('closes a tunnel on a bad frame, a call outside the API and a revoked token', async () => {
    const url = tunnelUrl(primary.url);
    const created = await nodeToken('strict');
    await joinAs(created.token, 'n_strict');
    const headers = {
      authorization: `Bearer ${created.token}`,
      'x-vespiary-node': 'n_strict',
    };

    const first = /** @type {{ ws: WebSocket }} */ (
      await rawTunnel(url, headers)
    );
    first.ws.send(
      JSON.stringify({
        type: 'request',
        id: 1,
        method: 'GET',
        path: '/cluster/info',
      })
    );
    const firstCode = await closeCode(first.ws);
    assert.equal(firstCode, 4002, 'hello comes first');

    const second = /** @type {{ ws: WebSocket }} */ (
      await rawTunnel(url, headers)
    );
    second.ws.send(
      JSON.stringify({ type: 'hello', session: 'session-1', version: VERSION })
    );
    const [welcome] = await once(second.ws, 'message');
    assert.equal(JSON.parse(String(welcome)).type, 'welcome');
    second.ws.send(
      JSON.stringify({ type: 'request', id: 2, method: 'GET', path: '/tokens' })
    );
    const secondCode = await closeCode(second.ws);
    assert.equal(secondCode, 4002, 'no generic forwarding');
    await waitUntil(
      async () => {
        const events = await primary.services.eventsLog.list({
          types: ['node.tunnel'],
          subjectId: 'n_strict',
        });
        return events.some(event => event.data.state === 'down');
      },
      { what: 'the server to record the second tunnel closing' }
    );

    /**
     * Reads transitions after the primary has processed the socket close.
     * @returns {Promise<VespiaryEvent[]>}
     */
    const loggedChanges = () =>
      primary.services.eventsLog.list({
        types: ['node.tunnel'],
        subjectId: 'n_strict',
      });
    await waitUntil(
      async () => {
        const logged = await loggedChanges();
        return logged.length === 2;
      },
      { what: 'the first tunnel close in the log' }
    );

    const third = /** @type {{ ws: WebSocket }} */ (
      await rawTunnel(url, headers)
    );
    third.ws.send(
      JSON.stringify({ type: 'hello', session: 'session-1', version: VERSION })
    );
    const [again] = await once(third.ws, 'message');
    assert.equal(JSON.parse(String(again)).resumed, true);
    third.ws.send(
      JSON.stringify({
        type: 'request',
        id: 3,
        method: 'GET',
        path: '/cluster/info',
      })
    );
    const [info] = await once(third.ws, 'message');
    const answer = JSON.parse(String(info));
    assert.equal(answer.ok, true);
    assert.equal(answer.result.boundNode, 'n_strict');

    await primary.services.tokens.revoke(created.id);
    const thirdCode = await closeCode(third.ws);
    assert.equal(thirdCode, 4001);

    await waitUntil(
      async () => {
        const logged = await loggedChanges();
        return logged.length === 4;
      },
      { what: 'the tunnel changes in the log' }
    );
    const changes = await loggedChanges();
    assert.deepEqual(
      changes.map(event => [event.data.state, event.data.resumed, event.level]),
      [
        ['up', false, 20],
        ['down', undefined, 40],
        ['up', true, 20],
        ['down', undefined, 40],
      ]
    );
  });

  it('closes the tunnel of a removed node and opens it no more', async () => {
    const url = tunnelUrl(primary.url);
    const created = await nodeToken('removed');
    await joinAs(created.token, 'n_removed');
    const other = await nodeToken('neighbour');
    await joinAs(other.token, 'n_neighbour');
    /**
     * @param {string} token
     * @param {string} nodeId
     * @returns {Promise<WebSocket>} The open socket.
     */
    const open = async (token, nodeId) => {
      const { ws } = /** @type {{ ws: WebSocket }} */ (
        await rawTunnel(url, {
          authorization: `Bearer ${token}`,
          'x-vespiary-node': nodeId,
        })
      );
      ws.send(
        JSON.stringify({ type: 'hello', session: nodeId, version: VERSION })
      );
      await once(ws, 'message');

      return ws;
    };
    const gone = await open(created.token, 'n_removed');
    const stays = await open(other.token, 'n_neighbour');

    const removed = await primary.adminFetch('/api/v1/nodes/n_removed', {
      method: 'DELETE',
    });
    assert.equal(removed.status, 204);

    const code = await closeCode(gone);
    assert.equal(code, 4001);
    assert.equal(hub.connected('n_neighbour'), true);
    await waitUntil(
      async () => {
        const page = await hub.history({
          node: 'n_removed',
          hours: 1,
          offset: 0,
          limit: 5,
        });
        return page.sessions[0]?.reason === 'drained and removed';
      },
      { what: 'the history to say the node was removed' }
    );
    const again = await rawTunnel(url, {
      authorization: `Bearer ${created.token}`,
      'x-vespiary-node': 'n_removed',
    });
    assert.deepEqual(again, { status: 401 });

    stays.close();
    await closeCode(stays);
  });

  it('closes a refused upgrade though the client keeps its side open', async t => {
    const { hostname, port } = new URL(primary.url);
    // The tunnel's path without a token, and a path nothing upgrades.
    for (const path of [TUNNEL_PATH, '/elsewhere']) {
      const client = connect({
        host: hostname,
        port: Number(port),
        allowHalfOpen: true,
      });
      t.after(() => client.destroy());
      client.on('error', () => {});
      client.resume();
      client.write(
        `GET ${path} HTTP/1.1\r\nHost: primary\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`
      );
      await once(client, 'end');

      // Writing fails once the primary has let the whole connection go.
      await waitUntil(
        () => {
          client.write('x');
          return client.destroyed;
        },
        { what: `the connection to ${path} to end`, timeoutMs: 2000 }
      );
    }
  });

  it('resends a call when the tunnel comes back and falls back to HTTPS while it is down', async t => {
    const created = await nodeToken('resume');
    await joinAs(created.token, 'n_resume');
    const tunnel = createTunnelClient({
      primaryUrl: primary.url,
      token: created.token,
    });
    const client = createRemoteQueueClient({
      primaryUrl: primary.url,
      token: created.token,
      tunnel,
    });
    const node = {
      nodeId: 'n_resume',
      log: silent,
      retryMinMs: 20,
      handlers: {
        health: async () => ({
          ok: true,
          version: VERSION,
          uptimeMs: 1,
          time: 1,
        }),
        status: async () => ({}),
        logs: async () => ({ text: '' }),
      },
    };

    const viaHttps = await client.info();
    assert.equal(
      viaHttps.boundNode,
      'n_resume',
      'HTTPS while there is no tunnel'
    );

    t.after(() => tunnel.stop());
    tunnel.start(node);
    await waitUntil(() => hub.connected('n_resume') && tunnel.connected(), {
      what: 'both ends of the tunnel',
    });
    const over = await client.info();
    assert.equal(over.boundNode, 'n_resume');

    await tunnel.stop();
    await waitUntil(() => !hub.connected('n_resume'), { what: 'the drop' });
    const waiting = hub.call('n_resume', 'health', {}, { timeoutMs: 5_000 });
    tunnel.start(node);
    const health = await waiting;
    assert.equal(health.ok, true);

    const malformed = createTunnelClient({
      primaryUrl: primary.url,
      token: created.token,
    });
    t.after(() => malformed.stop());
    await tunnel.stop();
    malformed.start({
      ...node,
      handlers: { ...node.handlers, status: async () => ({ nope: 1 }) },
    });
    await waitUntil(() => hub.connected('n_resume') && malformed.connected(), {
      what: 'the malformed node’s tunnel',
    });
    await assert.rejects(
      hub.call('n_resume', 'status'),
      /**
       * @param {any} error
       * @returns {boolean}
       */ error => error.code === 'E_UNAVAILABLE',
      "a node's answer must match the op"
    );
    await malformed.stop();
  });

  it('names its ops only to a primary that takes them, asking before every hello', async t => {
    // An older primary: it reads the hello, then closes as it would on a
    // field it does not know.
    const older = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(older, 'listening');
    /** @type {any[]} */
    const hellos = [];
    older.on('connection', ws =>
      ws.once('message', data => {
        hellos.push(JSON.parse(String(data)));
        ws.close(4002, 'bad frame');
      })
    );
    const { port } = /** @type {AddressInfo} */ (older.address());
    let takesOps = false;
    const tunnel = createTunnelClient({
      primaryUrl: `http://127.0.0.1:${port}`,
      token: 'vsp_node_x_aaaaaaaaaaaaaaaaaaaaaaaa',
    });
    tunnel.start({
      nodeId: 'n_new',
      log: silent,
      retryMinMs: 10,
      retryMaxMs: 10,
      handlers: /** @type {any} */ ({
        health: () => ({}),
        'janitor.run': () => ({}),
      }),
      announce: async () => takesOps,
    });
    t.after(async () => {
      await tunnel.stop();
      older.close();
    });
    await waitUntil(() => hellos.length > 0, { what: 'the first hello' });
    takesOps = true;
    await waitUntil(() => hellos.some(hello => hello.ops), {
      what: 'a hello naming the ops',
    });
    assert.equal(
      'ops' in hellos[0],
      false,
      'an older primary gets the hello it knows'
    );
    assert.deepEqual(hellos.find(hello => hello.ops).ops, [
      'health',
      'janitor.run',
    ]);
  });

  it('asks the primary before each hello whether it takes ops, keeping the last answer when it cannot', async () => {
    const { token } = await nodeToken('ops-probe');
    const client = createRemoteQueueClient({ primaryUrl: primary.url, token });
    assert.equal(client.supports(TUNNEL_OPS_FEATURE), null, 'not asked yet');
    const takes = await primaryTakesOps(client);
    assert.equal(takes, true, 'this primary serves tunnel-ops');

    // A primary upgraded while the tunnel was down: the heartbeat that would
    // tell has not come yet, but the hello asks first.
    /** @type {string[] | null} */
    let served = ['git-grants'];
    /** @type {string[] | null} */
    let known = null;
    const upgrading = /** @type {any} */ ({
      info: async () => {
        if (!served) {
          throw new Error('the primary is restarting');
        }
        known = served;
      },
      supports: (/** @type {string} */ feature) =>
        known ? known.includes(feature) : null,
    });
    const older = await primaryTakesOps(upgrading);
    assert.equal(older, false, 'an older primary is not told the ops');
    served = ['git-grants', TUNNEL_OPS_FEATURE];
    const upgraded = await primaryTakesOps(upgrading);
    assert.equal(upgraded, true, 'the upgraded one is, before any heartbeat');
    served = null;
    const unreachable = await primaryTakesOps(upgrading);
    assert.equal(unreachable, true, 'the last answer stands');
  });

  it("lets a node in with a good token after strangers at the same proxy's address failed", async () => {
    await using proxied = await startTestDaemon({
      modules: [createClusterModule()],
    });
    const url = tunnelUrl(proxied.url);
    const { token } = await proxied.services.tokens.create({
      label: 'behind-proxy',
      role: 'node',
    });
    await createRemoteQueueClient({ primaryUrl: proxied.url, token }).join({
      nodeId: 'n_behindproxy',
      name: 'n_behindproxy',
      labels: [],
      capacity: 1,
      version: VERSION,
    });
    /** @type {unknown[]} */
    const refused = [];

    for (let i = 0; i <= 30; i += 1) {
      const answer = await rawTunnel(url, {
        'x-forwarded-for': `203.0.113.${i}`,
      });
      refused.push(answer);
    }

    assert.deepEqual(refused.at(0), { status: 401 });
    assert.deepEqual(refused.at(-1), { status: 429 });
    const node = await rawTunnel(url, {
      authorization: `Bearer ${token}`,
      'x-vespiary-node': 'n_behindproxy',
      'x-forwarded-for': '192.0.2.10',
    });
    assert.ok('ws' in node, JSON.stringify(node));
    node.ws.terminate();
  });

  it('keeps calls on HTTPS when the primary has no tunnel', async t => {
    await using old = await startTestDaemon({ modules: [] });
    const tunnel = createTunnelClient({
      primaryUrl: old.url,
      token: 'vsp_node_x_aaaaaaaaaaaaaaaaaaaaaaaa',
    });
    /** @type {string[]} */
    const lines = [];
    tunnel.start({
      nodeId: 'n_old',
      log: createLogger({
        level: 'warn',
        destination: {
          write: (/** @type {string} */ line) => lines.push(line),
        },
      }),
      retryMinMs: 20,
      handlers: /** @type {any} */ ({}),
    });
    t.after(() => tunnel.stop());
    await waitUntil(() => lines.some(line => /calls use HTTPS/.test(line)), {
      what: 'the failed upgrade',
    });
    assert.equal(tunnel.connected(), false);
    await tunnel.stop();
  });
});
