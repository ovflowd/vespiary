import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { json } from 'node:stream/consumers';
import { it } from 'node:test';

import { BODY_LIMIT } from '#api/constants.mjs';
import { compactTests } from '#executor/check-report.mjs';

import { CHECK_RUNS_FEATURE } from '../constants.mjs';
import { createRemoteQueueClient } from '../remote-queue.mjs';

/** @import { AddressInfo } from 'node:net' */

it('drops test reports that do not fit a request to the primary', async t => {
  /** @type {any[]} */
  const bodies = [];
  const shadow = { reason: 'full', rules: [], paths: [], guards: [] };
  const server = createServer(async (request, response) => {
    const reading = request.method === 'POST' ? json(request) : undefined;
    const sent = await reading;
    bodies.push(sent);
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ features: [CHECK_RUNS_FEATURE] }));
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

  const compact = compactTests([
    { id: 'a'.repeat(64), file: 'a.test.js', name: 'a', status: 'passed' },
  ]);
  const checkRuns = [
    {
      index: 0,
      command: 'test',
      code: 0,
      reason: 'exit',
      durationMs: 1,
      compact,
    },
  ];
  const extra = 'x'.repeat(BODY_LIMIT - 220);
  for (const [filler, kept] of /** @type {const} */ ([
    ['', true],
    [extra, false],
  ])) {
    await client.complete('j', 'lease', {
      resultText: filler,
      metadata: { checkRuns, model: 'made-up' },
    });
    const done = bodies.at(-1).metadata;
    await client.fail('j', 'lease', {
      error: filler || 'x',
      checkRuns,
      shadow,
    });
    const [failed] = bodies.at(-1).checkRuns;
    assert.equal(bodies.at(-1).shadow, undefined);
    for (const run of [done.checkRuns[0], failed]) {
      assert.equal(Boolean(run.compact), kept);
      assert.equal(run.oversize, kept ? undefined : true);
    }
    assert.equal(done.model, 'made-up');
  }
});
