import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { createClusterModule } from '#cluster/index.mjs';
import { prepareJoin } from '#cluster/join.mjs';
import { createRemoteQueueClient } from '#cluster/remote-queue.mjs';
import { VERSION } from '#core/version.mjs';
import { ownerPost, startTestDaemon } from '#test/daemon.mjs';

import { joinCommand } from '../routes/node-join.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */

describe('tokens for new nodes', () => {
  /** @type {TestDaemon} */
  let d;

  before(async () => {
    d = await startTestDaemon({ modules: [createClusterModule()] });
  });

  after(async () => {
    await d.stop();
  });

  /**
   * Asks for a join token as the admin over the socket.
   *
   * @param {Record<string, unknown>} body
   * @returns {Promise<{ response: Response, body: Awaited<ReturnType<Response['json']>> }>}
   */
  const create = async body => {
    const response = await d.adminFetch('/api/v1/nodes/join-tokens', {
      method: 'POST',
      body,
    });
    const answer = await response.json();
    return { response, body: answer };
  };

  it('creates a node token once, with the command that joins a machine through it', async () => {
    await d.services.settings.update('instance', {
      publicUrl: 'https://vespiary.example.com/',
    });
    const { response, body } = await create({
      name: 'gpu-box',
      ttlSec: 7 * 86_400,
      capabilities: ['agents', 'files'],
    });
    assert.equal(response.status, 201);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(body.token.role, 'node');
    assert.equal(body.token.label, 'gpu-box');
    assert.ok(body.token.expiresAt > Date.now());
    assert.equal(body.url, 'https://vespiary.example.com');
    assert.equal(
      body.command,
      [
        `VESPIARY_JOIN_CODE=${body.token.token} \\`,
        '  vespiary init \\',
        '  --join https://vespiary.example.com \\',
        '  --token env:VESPIARY_JOIN_CODE \\',
        '  --node-name gpu-box \\',
        '  --capabilities agents,files',
      ].join('\n')
    );
    assert.deepEqual(body.warnings, []);

    const listed = await d.services.tokens.list({ includeRevoked: false });
    const row = listed.find(token => token.id === body.token.id);
    assert.equal(row?.role, 'node');
    assert.ok(
      !JSON.stringify(listed).includes(body.token.token),
      'never shown again'
    );

    const audits = await d.services.audit.list({ action: 'token.create' });
    const audit = audits.find(entry => entry.target === body.token.id);
    assert.deepEqual(audit?.data, {
      label: 'gpu-box',
      role: 'node',
      ttlSec: 7 * 86_400,
      capabilities: ['agents', 'files'],
    });
    assert.ok(!JSON.stringify(audits).includes(body.token.token));

    const joined = await createRemoteQueueClient({
      primaryUrl: d.url,
      token: body.token.token,
    }).join({
      nodeId: 'n_gpubox',
      name: 'gpu-box',
      labels: [],
      capacity: 1,
      version: VERSION,
    });
    assert.equal(joined.node.id, 'n_gpubox', 'the token joins a node');
    const { expiresAt } = await d.services.tokens.get(body.token.id);
    const left = Number(expiresAt) - Date.now();
    assert.ok(Math.abs(left - 7 * 86_400_000) < 60_000, 'ttlSec, from now');
  });

  it('ends with the owner who made it, unless a machine has joined with it', async () => {
    const { people, tokens } = d.services;
    await people.create({ name: 'Stays', roles: ['owner'] });
    const maker = await people.create({ name: 'Maker', roles: ['owner'] });
    const post = await ownerPost(d, maker.id);
    /** @type {Record<string, { id: string, token: string }>} */
    const made = {};

    for (const name of ['unused', 'checked', 'joined']) {
      const { status, body } = await post('/nodes/join-tokens', { name });
      assert.equal(status, 201);
      made[name] = body.token;
    }

    // `init --join` only swaps the code; the daemon's first start joins.
    const plan = await prepareJoin({ url: d.url, token: made.checked.token });
    made.swapped = { id: '', token: plan.cluster.nodeToken };
    const machine = {
      nodeId: 'n_joined',
      name: 'joined',
      labels: [],
      capacity: 1,
      version: VERSION,
    };
    const client = createRemoteQueueClient({
      primaryUrl: d.url,
      token: made.joined.token,
    });
    await client.join(machine);

    await people.update(maker.id, { roles: ['member'] });

    for (const name of ['unused', 'checked', 'swapped']) {
      await assert.rejects(
        createRemoteQueueClient({
          primaryUrl: d.url,
          token: made[name].token,
        }).join({ ...machine, nodeId: `n_${name}`, name }),
        { code: 'E_UNAUTHENTICATED' },
        name
      );
    }

    await people.remove(maker.id);
    await tokens.revokeOrphans();
    const beat = await client.nodeHeartbeat();
    assert.equal(beat.draining, false);
    await client.smokeLease();
    const again = await client.join(machine);
    assert.equal(again.node.id, 'n_joined');
  });

  it('warns when other machines could not use the address', async () => {
    await d.services.settings.update('instance', { publicUrl: null });
    const local = await create({
      name: 'laptop',
      url: 'http://127.0.0.1:7700',
    });
    assert.equal(local.response.status, 201);
    assert.match(
      local.body.warnings[0],
      /only reaches this primary from this machine/
    );
    const plain = await create({
      name: 'nas',
      url: 'http://nas.lan:7700',
      capabilities: [],
    });
    assert.match(plain.body.warnings[0], /--insecure/);
    assert.match(plain.body.command, /--capabilities none$/);
  });

  it('is for admins only, and validates the name', async () => {
    const { token } = await d.services.tokens.create({
      label: 'ops',
      role: 'operator',
    });
    const refused = await d.httpFetch('/api/v1/nodes/join-tokens', {
      method: 'POST',
      token,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'sneaky' }),
    });
    assert.equal(refused.status, 403);
    const bad = await create({ name: 'two words' });
    assert.equal(bad.response.status, 400);
    const noUrl = await create({ name: 'x', url: 'ftp://example.com' });
    assert.equal(noUrl.response.status, 400);
  });

  it('quotes what a shell would read otherwise', () => {
    assert.equal(
      joinCommand({
        url: 'https://example.com/a b',
        token: 'vsp_node_x_y',
        name: 'box',
        capabilities: ['files'],
      }),
      [
        'VESPIARY_JOIN_CODE=vsp_node_x_y \\',
        '  vespiary init \\',
        "  --join 'https://example.com/a b' \\",
        '  --token env:VESPIARY_JOIN_CODE \\',
        '  --node-name box \\',
        '  --capabilities files',
      ].join('\n')
    );
  });

  it('is refused on a satellite, which takes no nodes, and mints nothing', async () => {
    const { token } = await d.services.tokens.create({
      label: 'sat-join',
      role: 'node',
    });
    await using satellite = await startTestDaemon({
      env: {
        VESPIARY_CLUSTER_MODE: 'satellite',
        VESPIARY_PRIMARY_URL: d.url,
        VESPIARY_NODE_TOKEN: token,
        VESPIARY_NODE_NAME: 'sat-join',
      },
      modules: [
        createClusterModule({ satellite: { intervalMs: 50, retryMinMs: 50 } }),
      ],
    });
    const refused = await satellite.adminFetch('/api/v1/nodes/join-tokens', {
      method: 'POST',
      body: { name: 'behind-sat' },
    });
    assert.equal(refused.status, 409);
    const body = await refused.json();
    assert.match(body.error.message, /add them on its primary/);
    const minted = await satellite.services.tokens.list({
      includeRevoked: true,
    });
    assert.ok(
      !minted.some(row => row.label === 'behind-sat'),
      'no token was created'
    );
  });
});
