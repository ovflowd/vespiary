import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { json } from 'node:stream/consumers';
import { it } from 'node:test';

import { BODY_LIMIT } from '#api/constants.mjs';
import { compactTests, withoutSeen } from '#executor/check-report.mjs';

import { CHECK_RUNS_FEATURE, SEEN_TESTS_FEATURE } from '../constants.mjs';
import { createRemoteQueueClient } from '../remote-queue.mjs';

/** @import { AddressInfo } from 'node:net' */

it('drops test reports that do not fit a request to the primary', async t => {
  /** @type {any[]} */
  const bodies = [];
  const features = [CHECK_RUNS_FEATURE, SEEN_TESTS_FEATURE];
  const server = createServer(async (request, response) => {
    const reading = request.method === 'POST' ? json(request) : undefined;
    const sent = await reading;
    bodies.push(sent);
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ features }));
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
    await client.fail('j', 'lease', { error: filler || 'x', checkRuns });
    const [failed] = bodies.at(-1).checkRuns;
    for (const run of [done.checkRuns[0], failed]) {
      assert.equal(Boolean(run.compact), kept);
      assert.equal(run.oversize, kept ? undefined : true);
    }
    assert.equal(done.model, 'made-up');
  }

  // What was only seen goes first.
  const seen = {
    format: 'node',
    ran: 1,
    failed: 0,
    flaky: 0,
    tests: [
      {
        id: 'b'.repeat(64),
        file: '',
        name: 'x'.repeat(300),
        result: 'passed',
        durationMs: 31_000,
      },
    ],
  };
  const told = { ...checkRuns[0], index: 1, compact: undefined, seen };
  const runs = /** @type {any[]} */ ([told, ...checkRuns, told]);
  /** @param {number} spare - Room without what was seen
   * @param {any[]} list - Check runs
   * @returns {Promise<any[]>} What the primary gets */
  const sent = async (spare, list) => {
    const base = { jobId: 'j', leaseToken: 'lease', resultText: '' };
    const bare = withoutSeen(list);
    const size = JSON.stringify({
      ...base,
      metadata: { checkRuns: bare },
    }).length;
    await client.complete('j', 'lease', {
      resultText: 'x'.repeat(BODY_LIMIT - size - spare),
      metadata: { checkRuns: list },
    });
    const { checkRuns: got } = bodies.at(-1).metadata;
    return got;
  };
  const all = await sent(10_000, runs);
  assert.deepEqual(
    all.map(run => Boolean(run.seen)),
    [true, false, true]
  );
  for (const [spare, kept] of /** @type {const} */ ([
    [0, true],
    [-1, false],
  ])) {
    const got = await sent(spare, runs);
    assert.ok(got.every(run => run.seen === undefined));
    assert.equal(Boolean(got[1].compact), kept);
    const without = withoutSeen(runs);
    const plain = await sent(spare, without);
    assert.deepEqual(got, plain, 'as without what was seen');
  }
  const filler = 'x'.repeat(BODY_LIMIT - 1000);
  await client.fail('j', 'lease', { error: filler, checkRuns: runs });
  const [first, second] = bodies.at(-1).checkRuns;
  assert.equal(first.seen, undefined);
  assert.ok(second.compact);

  // An older primary keeps what a job ends with as it is, and agents read it.
  features.pop();
  await client.info();
  const older = await sent(10_000, runs);
  assert.ok(older.every(run => !('seen' in run)));
  assert.ok(older[1].compact);
  await client.fail('j', 'lease', { error: 'x', checkRuns: runs });
  assert.deepEqual(bodies.at(-1).checkRuns, older);
});
