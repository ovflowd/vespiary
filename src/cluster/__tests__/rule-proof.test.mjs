import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { json } from 'node:stream/consumers';
import { it } from 'node:test';

import { VERSION } from '#core/version.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { createProject } from '#test/services.mjs';

import { createClusterModule } from '../index.mjs';
import { createRemoteQueueClient } from '../remote-queue.mjs';

/** @import { AddressInfo } from 'node:net' */

it('gives the proof of a check rule only to a satellite that knows it', async t => {
  const primary = await startTestDaemon({ modules: [createClusterModule()] });
  t.after(() => primary.stop());
  await createProject(primary.services, 'demo');
  const { token } = await primary.services.tokens.create({
    label: 'sat',
    role: 'node',
  });
  const client = createRemoteQueueClient({ primaryUrl: primary.url, token });
  await client.join({
    nodeId: 'n_proofs',
    name: 'sat',
    labels: [],
    capacity: 2,
    version: VERSION,
  });
  const queued = await primary.services.queue.enqueue(
    {
      project: 'demo',
      title: 'Prove',
      prompt: 'x',
      mode: 'ro',
      metadata: { checks: [['true']], ruleProof: { digest: 'a', probes: 2 } },
    },
    { by: 'merge-queue' }
  );
  const older = await client.lease({ capacity: 2 });
  assert.equal(older, null);
  const leased = await client.lease({ capacity: 2, ruleProof: true });
  assert.equal(leased?.id, queued.id);
});

it('sends an older primary nothing that it would refuse', async t => {
  /** @type {any[]} */
  const bodies = [];
  const server = createServer(async (request, response) => {
    if (request.method === 'POST') {
      const body = await json(request);
      bodies.push(body);
    }
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ job: null, features: [] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const { port } = /** @type {AddressInfo} */ (server.address());
  const client = createRemoteQueueClient({
    primaryUrl: `http://127.0.0.1:${port}`,
    token: 'made-up-token',
  });
  await client.info();
  await client.lease({ capacity: 1, ruleProof: true });
  assert.equal(bodies.length, 1);
  assert.equal('ruleProof' in bodies[0], false);
});
