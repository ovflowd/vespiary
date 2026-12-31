import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { TOKEN_REFUSED } from '#core/errors.mjs';
import { VERSION } from '#core/version.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { routeModules } from '#test/route-modules.mjs';
import { createProject } from '#test/services.mjs';

import { createNodeToken } from './node-token.mjs';

/**
 * Sends a request but for the last byte of its body.
 *
 * @param {string} url - The daemon
 * @param {string} token - The bearer token
 * @param {string} path - The API path
 * @param {object} body - The JSON body
 * @returns {() => Promise<{ status: number, body: string }>} Sends the rest
 */
const hold = (url, token, path, body) => {
  const { hostname, port } = new URL(url);
  const payload = JSON.stringify(body);
  const socket = connect({ host: hostname, port: Number(port) });
  let answer = '';
  socket.on('data', chunk => (answer += chunk));
  const closed = new Promise(resolve => socket.on('close', resolve));
  const head = [
    `POST /api/v1${path} HTTP/1.1`,
    `host: ${hostname}:${port}`,
    'connection: close',
    'content-type: application/json',
    `authorization: Bearer ${token}`,
    `content-length: ${Buffer.byteLength(payload)}`,
  ].join('\r\n');
  socket.write(`${head}\r\n\r\n${payload.slice(0, -1)}`);

  return async () => {
    socket.write(payload.slice(-1));
    await closed;
    return {
      status: Number(answer.split(' ')[1]),
      body: answer.split('\r\n\r\n')[1] ?? '',
    };
  };
};

it('refuses what a node held open while its token was revoked', async () => {
  await using daemon = await startTestDaemon({ modules: routeModules() });
  const { services, url } = daemon;
  await createProject(services, 'demo');
  const { id, token } = await createNodeToken(daemon, 'sat');
  const node = {
    nodeId: 'n_01hzzzzzzzzzzzzzzzzzzzzzzz',
    name: 'sat',
    labels: [],
    capacity: 5,
    version: VERSION,
  };

  /**
   * @param {string} path - The API path
   * @param {object} body - The JSON body
   * @returns {Promise<any>} The answer to an ordinary call
   */
  const post = async (path, body) => {
    const response = await fetch(`${url}/api/v1${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 200, path);
    return response.json();
  };

  await post('/cluster/join', node);
  for (const title of ['first', 'second']) {
    await services.queue.enqueue(
      { project: 'demo', title, prompt: 'x' },
      { by: 'test' }
    );
  }
  const { job } = await post('/cluster/lease', {});
  const lease = { jobId: job.id, leaseToken: job.leaseToken };

  /** @type {[string, object][]} */
  const calls = [
    ['/cluster/join', { ...node, labels: ['gpu'], capacity: 9 }],
    ['/cluster/lease', {}],
    ['/cluster/heartbeat', lease],
    ['/cluster/running', lease],
    ['/cluster/complete', { ...lease, metadata: {} }],
    ['/cluster/git/grant', { ...lease, purpose: 'job' }],
  ];
  const held = calls.map(([path, body]) => ({
    path,
    finish: hold(url, token, path, body),
  }));
  // Lets each request pass the first token check before the token ends.
  await sleep(1000);
  const before = await services.jobs.list({});
  const joined = await services.nodes.get(node.nodeId);
  await services.tokens.revoke(id);

  for (const { path, finish } of held) {
    const answer = await finish();
    assert.equal(answer.status, 401, `${path} ${answer.body}`);
    assert.ok(answer.body.includes(TOKEN_REFUSED), path);
  }

  const after = await services.jobs.list({});
  assert.deepEqual(after, before);
  const { labels, capacity } = await services.nodes.get(node.nodeId);
  assert.deepEqual(
    { labels, capacity },
    { labels: joined.labels, capacity: joined.capacity }
  );
});
