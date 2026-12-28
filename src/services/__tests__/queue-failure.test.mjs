import assert from 'node:assert/strict';
import { it } from 'node:test';

import { by, queueSuite } from './queue-fixture.mjs';

/** @import { createTestServices } from '#test/services.mjs' */

/** @type {Awaited<ReturnType<typeof createTestServices>>} */
let t;

queueSuite(
  enqueue => {
    it('requeues retryable failures with backoff and parks them when attempts run out', async () => {
      const job = await enqueue('flaky', { maxAttempts: 2 });
      const first = await t.services.queue.lease({ nodeId: 'n1' });
      assert.equal(first?.id, job.id);
      const requeued = await t.services.queue.fail(
        job.id,
        String(first?.leaseToken),
        { error: 'boom', exitCode: 1 }
      );
      assert.equal(requeued.state, 'queued');
      assert.equal(requeued.attempts, 1);
      assert.equal(requeued.rank, job.rank);
      assert.equal(requeued.availableAt, t.clock.now() + 30_000);
      const tooEarly = await t.services.queue.lease({ nodeId: 'n1' });
      assert.equal(tooEarly, null);
      t.clock.advance(30_000);
      const second = await t.services.queue.lease({ nodeId: 'n1' });
      assert.equal(second?.id, job.id);
      const parked = await t.services.queue.fail(
        job.id,
        String(second?.leaseToken),
        { error: 'boom again' }
      );
      assert.equal(parked.state, 'parked');
      assert.equal(parked.attempts, 2);
      assert.equal(parked.metadata.parkReason, 'attempts');
      assert.equal(parked.error, 'boom again');
      const [parkedEvent] = t.eventsOf('job.parked');
      assert.equal(parkedEvent?.data.reason, 'attempts');
      assert.equal(parkedEvent?.data.title, 'flaky');
      assert.equal(t.eventsOf('job.requeued')[0]?.data.title, 'flaky');
      const resumed = await t.services.queue.resume(job.id, by);
      assert.equal(resumed.attempts, 0);
      assert.equal(resumed.availableAt, null);
    });

    it('requeues a usage-limited failure without using up an attempt, up to a cap', async () => {
      const job = await enqueue('limited', { maxAttempts: 1 });
      for (let round = 0; round < 20; round += 1) {
        const leased = await t.services.queue.lease({ nodeId: 'n1' });
        assert.equal(leased?.id, job.id);
        const requeued = await t.services.queue.fail(
          job.id,
          String(leased?.leaseToken),
          {
            error: "You've hit your weekly limit",
            usageLimited: { availableAt: t.clock.now() },
          }
        );
        assert.equal(requeued.state, 'queued');
        assert.equal(requeued.attempts, 0);
        assert.equal(requeued.availableAt, t.clock.now());
      }

      assert.equal(t.eventsOf('job.requeued')[0]?.data.reason, 'usage_limit');
      // Past the cap it counts, so a job cannot requeue forever.
      const last = await t.services.queue.lease({ nodeId: 'n1' });
      const parked = await t.services.queue.fail(
        job.id,
        String(last?.leaseToken),
        {
          error: "You've hit your weekly limit",
          usageLimited: { availableAt: t.clock.now() },
        }
      );
      assert.equal(parked.state, 'parked');
      assert.equal(parked.attempts, 1);
    });

    it('reserves scheduling history at enqueue', async () => {
      const job = await enqueue('client', {
        metadata: {
          providerCooldowns: { codex: t.clock.now() + 1000 },
          attemptedTargets: { '["codex",null]': null },
          usageLimitUntil: 1000,
          usageLimitRequeues: 20,
          fallback: { reason: 'fake' },
          custom: 'kept',
        },
      });
      assert.deepEqual(job.metadata, { custom: 'kept' });
    });

    for (const withFallback of [false, true]) {
      it(`leases past malformed history with fallbacks ${withFallback ? 'on' : 'off'}`, async () => {
        const { queue, settings } = t.services;
        if (withFallback) {
          await settings.update('swarm', { fallbacks: ['grok:next'] });
        }
        const first = await enqueue('legacy', { model: 'bad' });
        const healthy = await enqueue('healthy');
        const poison = { toString: null };
        await t.store.run('UPDATE jobs SET metadata = ? WHERE id = ?', [
          JSON.stringify({
            providerCooldowns: { codex: poison, grok: [t.clock.now() + 1000] },
            attemptedTargets: {
              '["codex","bad"]': withFallback
                ? poison
                : String(t.clock.now() + 1000),
              '["grok","next"]': poison,
            },
            usageLimitUntil: poison,
            usageLimitRequeues: poison,
          }),
          first.id,
        ]);
        const request = { nodeId: 'n1', unavailable: {} };
        const lease = await queue.lease(request);
        assert.equal(lease?.id, first.id);
        assert.equal(lease?.provider, 'codex');
        const next = await queue.lease(request);
        assert.equal(next?.id, healthy.id);
        const retry = await queue.fail(first.id, String(lease?.leaseToken), {
          error: 'weekly limit',
          usageLimited: { availableAt: t.clock.now() + 60000 },
        });
        assert.equal(retry.metadata.usageLimitRequeues, 1);
        const replacement = await queue.lease(request);
        assert.equal(replacement?.provider, withFallback ? 'grok' : undefined);
      });
    }

    it('keeps provider fallback metadata when counting a merge queue fix run', async () => {
      const { queue, settings } = t.services;
      await settings.update('swarm', { fallbacks: ['grok'] });
      const job = await enqueue('merge queue fix', {
        metadata: { mergeFix: 'j_failed' },
      });
      const first = await queue.lease({ nodeId: 'n1' });
      assert.equal(first?.id, job.id);
      const reset = t.clock.now() + 60_000;
      const waiting = await queue.fail(job.id, first.leaseToken, {
        error: 'weekly limit',
        usageLimited: { availableAt: reset },
      });
      assert.equal(waiting.metadata.usageLimitUntil, reset);

      const fallback = await queue.lease({ nodeId: 'n1' });
      assert.equal(fallback?.id, job.id);
      assert.equal(fallback.provider, 'grok');
      assert.equal(fallback.metadata.mergeRuns, 2);
      assert.deepEqual(
        [
          fallback.metadata.fallback?.from,
          fallback.metadata.fallback?.to,
          fallback.metadata.usageLimitUntil,
        ],
        ['codex', 'grok', undefined]
      );
    });

    it('remembers every CLI cooldown until reset', async () => {
      const { queue, settings } = t.services;
      await settings.update('swarm', {
        fallbacks: ['grok', 'claude', 'ollama:qwen:8b'],
      });
      const job = await enqueue('cycle');
      for (const provider of ['codex', 'grok', 'claude', 'ollama']) {
        const lease = await queue.lease({ nodeId: 'n1' });
        assert.equal(lease?.provider, provider);
        await queue.fail(job.id, String(lease?.leaseToken), {
          error: 'weekly limit',
          usageLimited: {
            availableAt: t.clock.now() + (provider === 'grok' ? 1000 : 60000),
          },
        });
      }
      const wait = await queue.lease({ nodeId: 'n1' });
      assert.equal(wait, null);
      t.clock.advance(1000);
      const reset = await queue.lease({ nodeId: 'n1' });
      assert.equal(reset?.provider, 'grok');
    });

    it('advances past rejected models and stops at exhaustion', async () => {
      const { queue, settings } = t.services;
      await settings.update('providers', {
        codex: { preferredModels: ['bad', 'other'] },
      });
      await settings.update('swarm', { fallbacks: ['codex:bad', 'grok:last'] });
      const job = await enqueue('reject', { maxAttempts: 5 });
      for (const model of ['bad', 'other', 'last']) {
        const lease = await queue.lease({ nodeId: 'n1' });
        assert.equal(lease?.model, model);
        const result = await queue.fail(job.id, String(lease?.leaseToken), {
          error: `unknown model ${model}`,
        });
        assert.equal(result.state, model === 'last' ? 'failed' : 'queued');
      }
    });

    it('drops only provider delays on a manual switch', async () => {
      const { queue, settings } = t.services;
      await settings.update('swarm', { fallbacks: ['grok'] });
      const job = await enqueue('switch');
      const first = await queue.lease({ nodeId: 'n1' });
      await queue.fail(job.id, String(first?.leaseToken), {
        error: 'weekly limit',
        usageLimited: { availableAt: t.clock.now() + 60000 },
      });
      await queue.setModel(job.id, { provider: 'claude' }, by);
      const next = await queue.lease({ nodeId: 'n1' });
      assert.equal(next?.provider, 'claude');
      assert.equal(next?.metadata.fallback, undefined);
      await queue.fail(job.id, String(next?.leaseToken), {
        error: 'temporary',
      });
      await queue.setModel(job.id, { provider: 'grok' }, by);
      const wait = await queue.lease({ nodeId: 'n1' });
      assert.equal(wait, null);
    });

    it('uses the next provider default on a CLI usage limit without skipping retry backoff', async () => {
      const { settings, queue } = t.services;
      await settings.update('swarm', { fallbacks: ['grok'] });
      await settings.update('providers', {
        grok: { preferredModels: ['grok-4'] },
      });
      const job = await enqueue('cli');
      const first = await queue.lease({ nodeId: 'n1' });
      await queue.fail(job.id, String(first?.leaseToken), {
        error: 'weekly limit',
        usageLimited: { availableAt: t.clock.now() + 60000 },
      });
      const second = await queue.lease({ nodeId: 'n1' });
      assert.equal(second?.provider, 'grok');
      assert.equal(second?.model, 'grok-4');
      await queue.fail(job.id, String(second?.leaseToken), {
        error: 'retry',
        retryable: true,
      });
      const wait = await queue.lease({ nodeId: 'n1' });
      assert.equal(wait, null);
    });

    it('fails non-retryable errors terminally', async () => {
      await enqueue('broken');
      const leased = await t.services.queue.lease({ nodeId: 'n1' });
      const failed = await t.services.queue.fail(
        String(leased?.id),
        String(leased?.leaseToken),
        {
          error: 'bad prompt',
          retryable: false,
        }
      );
      assert.equal(failed.state, 'failed');
      assert.equal(t.eventsOf('job.failed').length, 1);
      const retried = await t.services.queue.retry(failed.id, by);
      assert.equal(retried.state, 'queued');
      assert.equal(retried.error, null);
    });

    it('scrubs failed jobs before persistence and event delivery', async () => {
      const job = await enqueue('failure');
      const lease = await t.services.queue.lease({ nodeId: 'n1' });
      await t.services.queue.fail(job.id, String(lease?.leaseToken), {
        error: 'Bearer opaqueAgentFailure',
        retryable: false,
      });
      const stored = await t.store.get('SELECT error FROM jobs WHERE id = ?', [
        job.id,
      ]);
      const failed = t.eventsOf('job.failed');
      assert.equal(failed.length, 1);
      assert.doesNotMatch(
        JSON.stringify([stored, failed]),
        /opaqueAgentFailure/
      );
    });
  },
  services => {
    t = services;
  }
);
