import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { HOUR_MS } from '#core/constants.mjs';

import { runAgain } from '../queue/rerun.mjs';
import { by, queueSuite } from './queue-fixture.mjs';

/** @import { createTestServices } from '#test/services.mjs' */
/** @import { Project } from '../types.d.ts' */
/** @import { Job } from '../models.js' */

/** @type {Awaited<ReturnType<typeof createTestServices>>} */
let t;
/** @type {Project} */
let project;

/**
 * @param {string} id - Source job
 * @param {boolean} [sameCommit] - Pin the base
 * @returns {Promise<{ job: Job, approvalRef: string | null, mode: string }>}
 */
const repeatJob = (id, sameCommit = false) =>
  runAgain(t.services, id, { actor: by, sameCommit }, async input => {
    const job = await t.services.queue.enqueue(input, by);
    return { job, approvalRef: null };
  });

queueSuite(
  (enqueue, expectOrder) => {
    describe('run again', () => {
      it('resumes waiting jobs in place and rejects active jobs', async () => {
        const { queue } = t.services;
        const { id } = await enqueue('first');
        await enqueue('last');
        await assert.rejects(repeatJob(id), { code: 'E_CONFLICT' });
        await queue.park(id, by);
        const parked = await repeatJob(id);
        assert.equal(parked.mode, 'resumed');
        await queue.cancel(id, by);
        const cancelled = await repeatJob(id);
        assert.equal(cancelled.mode, 'resumed');
        await expectOrder(['first', 'last']);
        const lease = await queue.lease({ nodeId: 'n1' });
        await assert.rejects(repeatJob(id), { code: 'E_CONFLICT' });
        await queue.markRunning(id, String(lease?.leaseToken), {});
        await assert.rejects(repeatJob(id), { code: 'E_CONFLICT' });
      });

      for (const state of ['failed', 'cancelled']) {
        for (const maxAttempts of [1, 2]) {
          it(`runs a ${state} job again with a budget of ${maxAttempts}`, async () => {
            const { queue } = t.services;
            const { id } = await enqueue('first', { maxAttempts });
            await enqueue('last');
            const lease = await queue.lease({ nodeId: 'n1' });
            const failed = await queue.fail(id, String(lease?.leaseToken), {
              error: 'failed',
              retryable: state === 'cancelled',
            });
            if (state === 'cancelled') {
              if (failed.state === 'queued') {
                t.clock.advance(30_000);
                const next = await queue.lease({ nodeId: 'n1' });
                assert.equal(next?.id, id);
              }
              await queue.cancel(id, by);
            }
            const { mode, job } = await repeatJob(id);
            assert.equal(mode, maxAttempts === 1 ? 'new' : 'retried');
            assert.equal(job.id === id, maxAttempts === 2);
            assert.equal(job.attempts, maxAttempts === 1 ? 0 : 1);
            await expectOrder(['last', 'first']);
          });
        }
      }

      for (const fresh of [true, false]) {
        it(`offers cancelled work only on explicit repeat, fresh=${fresh}`, async () => {
          const { queue } = t.services;
          const { id } = await enqueue('ended', { mode: 'rw' });
          const lease = await queue.lease({ nodeId: 'n1' });
          await queue.markRunning(id, String(lease?.leaseToken), {});
          await queue.cancel(id, by);
          const idle = await queue.lease({ nodeId: 'n1' });
          assert.equal(idle, null);
          const copy = await queue.rerun(id, by, { startFresh: fresh });
          assert.equal(copy.metadata.unfinished.id, id);
          assert.equal(Boolean(copy.metadata.unfinished.fresh), fresh);
          assert.match(copy.metadata.unfinished.reason, /cancel/i);
        });
      }
      for (const end of ['cancelled', 'lost']) {
        it(`keeps the source of unfinished work when a lease is ${end} before it runs`, async () => {
          const { queue, jobs } = t.services;
          /**
           * @param {string} id - Job whose lease ends before it runs
           * @returns {Promise<Record<string, unknown>>} Its unfinished work
           */
          const interrupt = async id => {
            t.clock.advance(HOUR_MS);
            const lease = await queue.lease({ nodeId: 'n2' });
            assert.equal(lease?.id, id);
            if (end === 'cancelled') {
              await queue.cancel(id, by);
              await queue.retry(id, by);
            } else {
              t.clock.advance(HOUR_MS);
              await queue.reclaimExpired();
            }
            const { metadata } = await jobs.get(id);
            return metadata.unfinished;
          };
          const { id } = await enqueue('stopped', { mode: 'rw' });
          const lease = await queue.lease({ nodeId: 'n1' });
          await queue.markRunning(id, String(lease?.leaseToken), {});
          await queue.cancel(id, by);
          const copy = await queue.rerun(id, by);
          const kept = await interrupt(copy.id);
          assert.equal(kept.id, id);
          assert.equal(kept.node, 'n1');
          assert.equal(kept.reason, 'cancelled');
          await queue.cancel(copy.id, by);
          await queue.resume(id, by, { startFresh: true });
          const fresh = await interrupt(id);
          assert.equal(fresh.fresh, true);
          assert.equal(fresh.node, 'n1');
        });
      }
      it('knows that a resumed job has not run again yet', async () => {
        const { queue, jobs } = t.services;
        const { id } = await enqueue('parked', { mode: 'rw', maxAttempts: 1 });
        const lease = await queue.lease({ nodeId: 'n1' });
        const token = String(lease?.leaseToken);
        await queue.markRunning(id, token, {});
        const parked = await queue.fail(id, token, { error: 'broken' });
        assert.equal(parked.state, 'parked');
        await queue.resume(id, by, { startFresh: true });
        await queue.lease({ nodeId: 'n2' });
        await queue.cancel(id, by);
        await queue.retry(id, by);
        const { metadata } = await jobs.get(id);
        assert.equal(metadata.unfinished.node, 'n1');
        assert.equal(metadata.unfinished.fresh, true);
      });
      it('moves a successful branch base to the default or pins its recorded commit', async () => {
        const { queue } = t.services;
        const { id } = await enqueue('done', { baseRef: 'topic' });
        const lease = await queue.lease({ nodeId: 'n1' });
        const baseCommit = 'a'.repeat(40);
        await queue.complete(id, String(lease?.leaseToken), {
          metadata: { baseCommit },
        });
        const moved = await repeatJob(id);
        assert.equal(moved.mode, 'new');
        assert.equal(moved.job.metadata.rerunOf, id);
        assert.equal(moved.job.baseRef, project.defaultBranch);
        const pinned = await repeatJob(id, true);
        assert.equal(pinned.job.baseRef, baseCommit);
      });
    });

    it('reruns a finished job as a new job with the same options', async () => {
      const original = await enqueue('again', {
        priority: 7,
        mode: 'ro',
        labels: ['gpu'],
        branch: 'feature/x',
        metadata: { origin: 'chat' },
      });
      await assert.rejects(t.services.queue.rerun(original.id, by), {
        code: 'E_CONFLICT',
      });
      const leased = await t.services.queue.lease({
        nodeId: 'n1',
        labels: ['gpu'],
      });
      await t.services.queue.complete(original.id, String(leased?.leaseToken), {
        resultSummary: 'done',
      });
      const copy = await t.services.queue.rerun(original.id, { by: 'human' });
      assert.notEqual(copy.id, original.id);
      assert.equal(copy.state, 'queued');
      assert.equal(copy.createdBy, 'human');
      assert.deepEqual(copy.metadata, { rerunOf: original.id });
      for (const key of /** @type {const} */ ([
        'projectId',
        'title',
        'prompt',
        'kind',
        'provider',
        'model',
        'mode',
        'baseRef',
        'branch',
        'labels',
        'priority',
        'maxAttempts',
      ])) {
        assert.deepEqual(copy[key], original[key], key);
      }
      const kept = await t.services.jobs.get(original.id);
      assert.equal(kept.state, 'succeeded');
      assert.equal(kept.resultSummary, 'done');
      assert.equal(t.eventsOf('job.queued').at(-1)?.data.jobId, copy.id);
      await assert.rejects(t.services.queue.rerun('j_missing', by), {
        code: 'E_NOT_FOUND',
      });
    });

    it('reruns without the branch the executor named or a deleted parent', async () => {
      const parent = await enqueue('parent');
      const child = await enqueue('child', {
        mode: 'rw',
        kind: 'agent',
        parentId: parent.id,
      });
      await t.services.queue.cancel(parent.id, by);
      const leased = await t.services.queue.lease({ nodeId: 'n1' });
      assert.equal(leased?.id, child.id);
      const token = String(leased?.leaseToken);
      await t.services.queue.markRunning(child.id, token, {
        branch: `vespiary/${child.id}`,
      });
      await t.services.queue.complete(child.id, token, {});
      await t.services.jobs.remove({ ids: [parent.id] }, by);

      const copy = await t.services.queue.rerun(child.id, by);
      assert.equal(copy.branch, null);
      assert.equal(copy.parentId, null);
      assert.equal(copy.mode, 'rw');
      assert.equal(copy.kind, 'agent');

      const fallback = await enqueue('fallback', { mode: 'rw' });
      const second = await t.services.queue.lease({ nodeId: 'n1' });
      assert.equal(second?.id, copy.id);
      await t.services.queue.cancel(copy.id, by);
      const third = await t.services.queue.lease({ nodeId: 'n1' });
      assert.equal(third?.id, fallback.id);
      const thirdToken = String(third?.leaseToken);
      await t.services.queue.markRunning(fallback.id, thirdToken, {
        branch: `vespiary-${fallback.id}`,
      });
      await t.services.queue.complete(fallback.id, thirdToken, {});
      const again = await t.services.queue.rerun(fallback.id, by);
      assert.equal(again.branch, null);
    });

    it('preserves a null model across a preference change on rerun', async () => {
      const { queue, settings } = t.services;
      const job = await enqueue('default');
      const lease = await queue.lease({ nodeId: 'n1' });
      await queue.complete(job.id, String(lease?.leaseToken), {});
      await settings.update('providers', {
        codex: { preferredModels: ['new'] },
      });
      const copy = await queue.rerun(job.id, by);
      assert.equal(copy.model, null);
      const fresh = await enqueue('fresh');
      assert.equal(fresh.model, 'new');
    });

    it('retains the role pin on resume and accepts an explicit rerun override', async () => {
      const { queue, settings } = t.services;
      await settings.update('swarm', {
        review: { account: 'review-team', accountFailover: true },
      });
      const review = await enqueue('inspect', { kind: 'review' });
      assert.equal(review.accountId, 'review-team');
      await queue.park(review.id, by);
      const resumed = await queue.resume(review.id, by);
      assert.equal(resumed.metadata.accountFailover, true);
      await queue.cancel(review.id, by);
      const input = await queue.rerunInput(review.id, { accountId: null });
      assert.equal(input.accountId, null);
      const retried = await queue.retry(review.id, by, {
        accountId: 'replacement',
      });
      assert.equal(retried.accountId, 'replacement');
      assert.equal(retried.metadata.accountFailover, false);
    });
  },
  (services, testProject) => {
    t = services;
    project = testProject;
  }
);
