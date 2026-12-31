import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { startTestDaemon } from '#test/daemon.mjs';
import { routeModules } from '#test/route-modules.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */

const GIB = 1024 ** 3;

/** @type {TestDaemon} */
let d;

/**
 * Calls the API over the admin socket, or with a token.
 *
 * @param {string} method - HTTP method
 * @param {string} path - Path below /api/v1
 * @param {{ body?: unknown, token?: string }} [options] - What to send
 * @returns {Promise<{ status: number, body: any }>} The answer
 */
const call = async (method, path, { body, token } = {}) => {
  const url = `/api/v1${path}`;
  const send = token
    ? () =>
        d.httpFetch(url, {
          method,
          token,
          headers: { 'content-type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
        })
    : () => d.adminFetch(url, { method, body });
  const response = await send();
  const text = await response.text();

  return { status: response.status, body: text ? JSON.parse(text) : null };
};

/**
 * @param {string} id - The node
 * @param {Record<string, unknown>} stats - What it reports
 * @returns {Promise<void>}
 */
const report = (id, stats) => d.services.nodes.heartbeat(id, { stats });

/** What a node of this version reports, on a 16 GiB machine with 4 cores. */
const NEW_NODE = {
  memory: { total: 16 * GIB },
  cpu: { cores: 4 },
  nodeLimits: { applied: {}, isolated: true },
};

before(async () => {
  d = await startTestDaemon({ modules: routeModules() });
  await d.services.nodes.register({
    id: 'n_old',
    name: 'old-box',
    role: 'satellite',
    version: '0.2.0',
  });
  await d.services.nodes.register({
    id: 'n_new',
    name: 'new-box',
    role: 'satellite',
    version: '0.3.0',
  });
});

after(() => d.stop());

describe('node limits API', () => {
  it('asks for an update of a node too old to take them', async () => {
    const refused = await call('PUT', '/nodes/n_old/limits', {
      body: { jobs: 2 },
    });

    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.match(refused.body.error.message, /Update old-box first/);
    const read = await call('GET', '/nodes/n_old/limits');
    assert.deepEqual(read.body, {
      nodeId: 'n_old',
      values: {},
      report: null,
    });
  });

  it('refuses what the node cannot take', async () => {
    await report('n_new', NEW_NODE);

    for (const body of [
      { jobs: -1 },
      { maxTotal: '0M' },
      { memoryMax: '32G' },
      { cores: 64 },
      { other: 1 },
      { tasksMax: 4096 },
    ]) {
      const refused = await call('PUT', '/nodes/n_new/limits', { body });
      assert.equal(refused.status, 400, JSON.stringify(body));
    }

    const read = await call('GET', '/nodes/n_new/limits');
    assert.deepEqual(read.body.values, {});
  });

  it('keeps, replaces and clears them, and audits each change', async () => {
    const values = { jobs: 2, maxTotal: '8G', loadPerCpu: 2.5 };
    const set = await call('PUT', '/nodes/n_new/limits', { body: values });
    assert.equal(set.status, 200, JSON.stringify(set.body));
    assert.deepEqual(set.body.values, values);

    const less = await call('PUT', '/nodes/n_new/limits', {
      body: { jobs: 3 },
    });
    assert.deepEqual(less.body.values, { jobs: 3 });
    const cleared = await call('PUT', '/nodes/n_new/limits', { body: {} });
    assert.deepEqual(cleared.body.values, {});

    const entries = await d.services.audit.list({ action: 'node.limits' });
    assert.equal(entries.length, 3);
    assert.equal(entries[0]?.target, 'n_new');
  });

  it('takes none from a token, whatever its role', async () => {
    for (const role of ['admin', 'node', 'agent', 'observer']) {
      const { token } = await d.services.tokens.create({
        label: `limits ${role}`,
        role: /** @type {any} */ (role),
        ...(role === 'agent' && { scope: 'job:j_1' }),
      });
      const refused = await call('PUT', '/nodes/n_new/limits', {
        token,
        body: { jobs: 1 },
      });

      assert.ok(
        [401, 403].includes(refused.status),
        `${role}: ${refused.status}`
      );
    }

    const read = await call('GET', '/nodes/n_new/limits');
    assert.deepEqual(read.body.values, {});
  });

  it('forgets them with the node', async () => {
    await call('PUT', '/nodes/n_new/limits', { body: { jobs: 2 } });
    const removed = await call('DELETE', '/nodes/n_new');
    assert.equal(removed.status, 204);
    const stored = await d.services.kv.get('node-limits', 'n_new');
    assert.equal(stored, undefined);
  });
});
