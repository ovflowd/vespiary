import assert from 'node:assert/strict';
import { it } from 'node:test';

import { MINUTE_MS } from '#core/constants.mjs';
import { createProject, createTestServices } from '#test/services.mjs';

import { leaseRoutes } from '../lease-routes.mjs';
import { createRemoteQueueClient } from '../remote-queue.mjs';

it('delivers due Grok probes to a satellite leasing Codex on every poll', async () => {
  await using t = await createTestServices();
  const { services, clock } = t;
  const { queue, nodes, jobs } = services;
  await createProject(services);
  await nodes.register({
    id: 'n_busy',
    name: 'busy',
    role: 'satellite',
    version: '1.0.0',
  });
  const routes = leaseRoutes(undefined);
  const client = createRemoteQueueClient({
    primaryUrl: 'https://primary.test',
    token: 'test',
    async fetch(url, init) {
      const route = routes.find(r => String(url).endsWith(r.url));
      assert.ok(route);
      const request = {
        auth: { role: 'node', scope: 'node:n_busy' },
        body: JSON.parse(String(init?.body)),
        protocol: 'https',
        host: 'primary.test',
      };
      const result = await route.handler(
        /** @type {import('#src/types.d.ts').ModuleContext} */ ({ services }),
        /** @type {import('fastify').FastifyRequest} */ (request),
        /** @type {import('fastify').FastifyReply} */ ({})
      );
      return Response.json(result);
    },
  });
  /** @param {'grok'|'codex'} provider - Job provider */
  const enqueue = provider =>
    queue.enqueue(
      { project: 'demo', title: provider, prompt: 'work', provider },
      { by: 'test' }
    );
  const waiting = await enqueue('grok');
  /** @type {number[]} */
  const probes = [];
  for (let minute = 0; minute <= 120; minute += 15) {
    const ready = await enqueue('codex');
    const leased = await client.lease({
      unavailable: { grok: 'is unverified' },
      verifiedProviders: ['codex'],
      verificationDue: id => {
        assert.equal(id, 'grok');
        probes.push(minute);
      },
    });
    assert.equal(leased?.id, ready.id);
    await client.complete(ready.id, leased.leaseToken);
    clock.advance(15 * MINUTE_MS);
  }
  const parked = await jobs.get(waiting.id);
  assert.equal(parked.state, 'parked');
  assert.deepEqual(probes, [15, 30, 45, 60, 75, 90, 105]);
});
