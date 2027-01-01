import assert from 'node:assert/strict';
import { it } from 'node:test';

import { DAY_MS, HOUR_MS } from '#core/constants.mjs';
import { createLogger } from '#core/logger.mjs';
import { createSecrets } from '#core/secrets.mjs';
import { finding, head, report, finish, setup } from '#test/review.mjs';
import { createTestServices, TEST_KEY } from '#test/services.mjs';

import { createServices } from '../index.mjs';
import { retryCause } from '../queue/retry-cause.mjs';
import { by, queueSuite } from './queue-fixture.mjs';

/** @import {Job} from '../types.d.ts' */
/** @import {TestServices} from '#test/types.d.ts' */
/** @type {TestServices} */
let t;

const nodeId = 'node';
/** @returns {Promise<void>} A live worker after the quiet period */
async function later() {
  t.clock.advance(6 * HOUR_MS);
  await t.services.nodes.register({
    id: nodeId,
    name: 'Worker',
    role: 'member',
    version: '1',
  });
}

/** @param {string} error - Report from worker
 * @returns {Promise<Job>} Parked job */
async function fail(error) {
  const { queue } = t.services;
  const job = await queue.lease({ nodeId });
  assert.ok(job);
  return queue.fail(job.id, job.leaseToken, { error, retryable: true });
}

/** @returns {TestServices['services']} Fresh service objects on the same store */
function restart() {
  const { store, events, clock, paths } = t;
  return createServices({
    store,
    events,
    clock,
    paths,
    nodeId,
    log: createLogger({ level: 'silent' }),
    secrets: createSecrets(TEST_KEY),
  });
}

queueSuite(
  enqueue => {
    it('offers only once, charges one shared try and remembers the reason across restarts', async () => {
      const { queue } = t.services;
      await enqueue('network', { maxAttempts: 1 });
      const job = await fail('ECONNRESET at 12:00');
      /** @type {string[]} */
      const offers = [];
      /** @param {string[]} batch - Offered jobs */
      const wake = async batch => {
        offers.push(...batch);
      };
      await queue.considerParked(wake);
      assert.equal(offers.length, 0);
      await later();
      await assert.rejects(queue.agentResume(job.id, by, {}), /not available/);
      await queue.considerParked(wake);
      await restart().queue.considerParked(wake);
      assert.deepEqual(offers, [`${job.id} (network failure)`]);
      await assert.rejects(
        queue.limitTries(job.id, async () => {}),
        /queue_resume/
      );
      const resumed = await queue.agentResume(job.id, by, {});
      assert.equal(resumed.metadata.agentTries.used, 1);
      const again = await fail('connection reset by peer 42');
      assert.equal(again.state, 'parked');
      await later();
      const fresh = restart();
      await fresh.queue.considerParked();
      await fresh.queue.considerParked(wake);
      assert.equal(offers.length, 1);
      await fresh.queue.explainRetries([again]);
      assert.match(again.retryPlan?.note ?? '', /tried again.*same problem/);
      await assert.rejects(
        fresh.queue.agentResume(job.id, by, {}),
        /not available/
      );
    });
    it('waits for a live worker, retries only transient failures alone and stops at two different causes', async () => {
      const { queue } = t.services;
      await enqueue('gate', { maxAttempts: 1 });
      const check = await fail(
        'blocked: gate failing due to unrelated infrastructure'
      );
      await enqueue('provider', { maxAttempts: 1 });
      const job = await fail('provider unavailable');
      t.clock.advance(6 * HOUR_MS);
      await queue.considerParked();
      const offline = await t.services.jobs.get(job.id);
      assert.equal(offline.state, 'parked');
      await later();
      await queue.considerParked();
      const gate = await t.services.jobs.get(check.id);
      assert.equal(gate.state, 'parked');
      await fail('usage limit');
      await later();
      await queue.considerParked();
      const last = await fail('network failure');
      await later();
      await queue.considerParked();
      assert.equal(last.metadata.agentTries.used, 2);
      const spent = await t.services.jobs.get(job.id);
      assert.equal(spent.state, 'parked');
    });
    it('limits a project over a rolling day including after restart', async () => {
      const { queue } = t.services;
      for (let i = 0; i < 6; i++) {
        await enqueue(String(i), { maxAttempts: 1 });
        await fail('usage limit');
      }
      await later();
      await queue.considerParked();
      const fresh = restart();
      await fresh.queue.considerParked();
      const parked = await fresh.queue.list({ state: 'parked' });
      assert.equal(parked.length, 1);
      t.clock.advance(DAY_MS);
      await later();
      await fresh.queue.considerParked();
      const left = await fresh.queue.list({ state: 'parked' });
      assert.equal(left.length, 0);
    });
    it('does not treat an obsolete unanswered question as permission to retry', async () => {
      const { queue, requests } = t.services;
      const job = await enqueue('question', { maxAttempts: 1 });
      const lease = await queue.lease({ nodeId });
      assert.ok(lease);
      await requests.post({
        jobId: job.id,
        text: 'Which branch?',
        source: 'mcp',
        fromLabel: 'worker',
        kind: 'question',
      });
      await queue.fail(job.id, lease.leaseToken, { error: 'network failure' });
      await later();
      await queue.considerParked(async () => assert.fail('offered a question'));
      await queue.considerParked();
      const parked = await queue.list({ state: 'parked' });
      assert.equal(parked.length, 1);
    });
    it('spends only one attempt even when the next failure normally has free retries', async () => {
      const { queue } = t.services;
      await enqueue('provider', { maxAttempts: 3 });
      for (let i = 0; i < 3; i++) {
        await fail('provider unavailable');
        t.clock.advance(60000);
      }
      await later();
      await queue.considerParked();
      const lease = await queue.lease({ nodeId });
      assert.ok(lease);
      assert.equal(lease.attempts, 2);
      const job = await queue.fail(lease.id, lease.leaseToken, {
        error: 'worker disconnected',
        kind: 'connection',
      });
      assert.equal(job.state, 'parked');
    });
    it('honors the off switch even after an offer', async () => {
      const { queue, settings } = t.services;
      await enqueue('runner', { maxAttempts: 1 });
      const job = await fail('runner offline');
      await later();
      await queue.considerParked(async () => {});
      await settings.update('swarm', { parkedRetryHours: 0 });
      await assert.rejects(queue.agentResume(job.id, by, {}), /not available/);
      await queue.considerParked();
      const parked = await queue.list({ state: 'parked' });
      assert.equal(parked.length, 1);
    });
  },
  fixture => {
    t = fixture;
  }
);

it('rejects human and policy holds even with a transient phrase', () => {
  const row = { state: 'parked', metadata: { parkReason: 'attempts' } };
  for (const error of [
    'approval',
    'question',
    'decision',
    'outside text',
    'security',
    'policy',
    'signature',
    'must sign',
    'auth required',
    'awaiting input',
    'missing credentials',
    'signed out',
    'permission denied',
  ]) {
    assert.equal(
      retryCause({ ...row, error: `${error} network failure` }),
      undefined,
      error
    );
  }
  assert.equal(retryCause({ ...row, error: 'target moved' }), 'target moved');
  assert.equal(
    retryCause({ ...row, error: 'blocked: gate failing tests' }),
    undefined
  );
  assert.equal(
    retryCause({
      ...row,
      error: 'usage limit',
      metadata: { parkReason: 'held' },
    }),
    undefined
  );
});

for (const stage of ['review', 'fix']) {
  it(`keeps a ${stage} in its round and leaves a repeat parked`, async () => {
    await using db = await createTestServices();
    const root = await setup(db, { convergence: 'converge' });
    const { reviews, queue, nodes, jobs } = db.services;
    await reviews.tick();
    if (stage === 'fix') {
      await finish(db, report(head, [finding()]));
      await reviews.tick();
    }
    for (let i = 0; i < 2; i++) {
      const lease = await queue.lease({ nodeId });
      assert.ok(lease);
      assert.equal(lease.kind, stage === 'review' ? 'review' : 'agent');
      await queue.fail(lease.id, lease.leaseToken, {
        error: 'network failure',
      });
      await reviews.tick();
      db.clock.advance(6 * HOUR_MS);
      await nodes.heartbeat(nodeId);
      await reviews.tick();
      const before = await jobs.get(lease.id);
      assert.equal(before.state, 'parked');
      await queue.considerParked();
      const after = await jobs.get(lease.id);
      assert.equal(after.state, i === 0 ? 'queued' : 'parked');
    }
    const first = await jobs.get(root.id);
    assert.equal(first.metadata.agentTries.used, 1);
  });
}
