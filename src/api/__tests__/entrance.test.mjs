import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readdir } from 'node:fs/promises';
import { after, before, describe, it } from 'node:test';

import { WebSocket } from 'ws';

import { TUNNEL_PATH } from '#cluster/constants.mjs';
import { createClusterModule } from '#cluster/index.mjs';
import { socketFetch } from '#core/socket-fetch.mjs';
import { createMetricsModule } from '#metrics/index.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { socketPath } from '#test/socket.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */
/** @import { Entrance } from '../types.d.ts' */

const MACHINES = ['ssh://me@box-a', 'ssh://me@box-b'];

/**
 * @param {Response} response - An answer
 * @returns {number} The requests left in the window.
 */
const left = response => Number(response.headers.get('x-ratelimit-remaining'));

describe('the entrance of another machine', () => {
  /** @type {TestDaemon} */
  let d;
  /** @type {Entrance[]} */
  const entrances = [];
  /** @type {string[]} */
  const paths = [];

  before(async () => {
    d = await startTestDaemon({
      // Any proxy may say who calls: the machine still may not.
      env: { VESPIARY_TRUST_PROXY: 'true' },
      modules: [createClusterModule(), createMetricsModule()],
    });
    for (const [index, name] of MACHINES.entries()) {
      const path = socketPath(d.home, `${index}.sock`);
      const entrance = await d.daemon.server.app.openEntrance(path, name);
      paths.push(path);
      entrances.push(entrance);
    }
  });

  after(() => d.stop());

  /**
   * Calls the primary from one of the machines.
   *
   * @param {number} machine - Which one
   * @param {string} path - The path
   * @param {Record<string, string>} [headers] - The headers
   * @returns {Promise<Response>} The response.
   */
  const call = async (machine, path, headers) => {
    const response = await socketFetch(paths[machine], path, { headers });
    await response.text();

    return response;
  };

  it('gives nobody the rights of the admin socket', async () => {
    const own = await d.adminFetch('/api/v1/tokens');
    assert.equal(own.status, 200);
    const theirs = await call(0, '/api/v1/tokens');
    assert.equal(theirs.status, 401);
    const metrics = await call(0, '/metrics');
    assert.equal(metrics.status, 401);
  });

  it('counts the calls of each machine by themselves, whoever they say they are', async () => {
    const first = await call(0, '/healthz');
    const other = await call(1, '/healthz');
    for (const spoofed of ['203.0.113.1', '203.0.113.2', MACHINES[1]]) {
      await call(0, '/healthz', { 'x-forwarded-for': spoofed });
    }
    const last = await call(0, '/healthz');
    const otherLast = await call(1, '/healthz');

    assert.equal(left(first) - left(last), 4);
    assert.equal(left(other) - left(otherLast), 1);
  });

  it('takes the tunnel of a node, which has the machine as its address', async () => {
    const { token } = await d.services.tokens.create({
      label: 'box',
      role: 'node',
    });
    const joined = await socketFetch(paths[0], '/api/v1/cluster/join', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ nodeId: 'n_box1', name: 'box', version: '0.4.0' }),
    });
    assert.equal(joined.status, 200);
    const node = await d.services.nodes.get('n_box1');
    assert.equal(node.address, MACHINES[0]);

    const ws = new WebSocket(`ws+unix:${paths[0]}:${TUNNEL_PATH}`, {
      headers: {
        authorization: `Bearer ${token}`,
        'x-vespiary-node': 'n_box1',
        'x-forwarded-for': '127.0.0.1',
      },
    });
    await once(ws, 'open');
    ws.send(
      JSON.stringify({
        type: 'hello',
        session: 's-1234567890',
        version: '0.4.0',
      })
    );
    const [welcome] = await once(ws, 'message');
    assert.match(String(welcome), /"welcome"/);
    const response = await d.adminFetch('/api/v1/nodes/n_box1/tunnel');
    /** @type {any} */
    const view = await response.json();
    assert.equal(view.remoteAddress, MACHINES[0]);
    const { sessions } = await d.services.tunnelSessions.page({
      hours: 0,
      limit: 1,
      offset: 0,
    });
    assert.equal(sessions[0]?.remoteKind, 'SSH');
    const closed = once(ws, 'close');
    ws.close();
    await closed;
  });

  it('is gone once it closed', async () => {
    for (const entrance of entrances) {
      await entrance.close();
    }
    const names = await readdir(d.home);
    assert.ok(!names.some(name => name.endsWith('.sock')), names.join(' '));
    await assert.rejects(call(0, '/healthz'));
  });
});
