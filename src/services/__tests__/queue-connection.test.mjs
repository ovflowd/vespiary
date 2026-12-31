/** @import { Job } from '../types.d.ts' */

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { viewJobs } from '#services/list-view.mjs';
import { createProject, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';
/** @import { LeasedJob } from '../models.js' */
/** @import { NodeInfo } from '../models.js' */

const by = { by: 'tester' };
const LEASE_MS = 60_000;
const BACKOFF_MS = 30_000;

for (const driver of DRIVERS) {
  describe(`lost connections (${driver})`, () => {
    /** @type {Awaited<ReturnType<typeof createTestServices>>} */
    let t;
    /** @type {string} */
    let project;

    beforeEach(async () => {
      t = await createTestServices({
        driver,
        queue: { leaseTtlMs: LEASE_MS, backoffMs: () => BACKOFF_MS },
      });
      const created = await createProject(t.services);
      project = created.id;
    });
    afterEach(() => t.cleanup());

    /**
     * @param {Record<string, unknown>} [extra]
     * @returns {Promise<Job>}
     */
    const enqueue = (extra = {}) =>
      t.services.queue.enqueue(
        { project, title: 'Build', prompt: 'Build', maxAttempts: 1, ...extra },
        by
      );

    /**
     * @param {string} nodeId - Node that asks for work
     * @returns {Promise<LeasedJob>}
     */
    const start = async nodeId => {
      const leased = await t.services.queue.lease({ nodeId });
      assert.ok(leased, `${nodeId} gets the job`);
      await t.services.queue.markRunning(leased.id, leased.leaseToken, {
        pid: 1,
      });
      return leased;
    };

    /**
     * @param {string} nodeId - Node that takes the job and goes away
     * @returns {Promise<Job>}
     */
    const lose = async nodeId => {
      const { id } = await start(nodeId);
      t.clock.advance(LEASE_MS + 1);
      await t.services.queue.reclaimExpired();
      return t.services.jobs.get(id);
    };

    /**
     * @param {string} id - Node
     * @param {string[]} [labels] - Its labels
     * @returns {Promise<NodeInfo>}
     */
    const register = (id, labels) =>
      t.services.nodes.register({
        id,
        name: id,
        role: 'member',
        version: '1',
        labels,
      });

    it('gives a live previous node a bounded head start after loss', async () => {
      await enqueue({ mode: 'rw' });
      await lose('n1');
      t.clock.advance(BACKOFF_MS);
      await register('n1');
      const early = await t.services.queue.lease({ nodeId: 'n2' });
      assert.equal(early, null);
      t.clock.advance(60_000);
      await register('n1');
      const moved = await start('n2');
      assert.equal(moved.metadata.unfinished.node, 'n1');
      assert.match(moved.metadata.unfinished.reason, /connection/i);
    });

    it('allows a full lease period after startup for overdue jobs to reconnect', async () => {
      const { queue } = t.services;
      await enqueue();
      const { id } = await start('n1');
      await t.store.run('UPDATE jobs SET lease_expires_at = ? WHERE id = ?', [
        t.clock.now() - 1,
        id,
      ]);
      t.clock.advance(LEASE_MS - 1);
      const early = await queue.reclaimExpired();
      assert.deepEqual(early.requeued, []);
      t.clock.advance(1);
      const due = await queue.reclaimExpired();
      assert.deepEqual(due.requeued, [id]);
    });

    it('renews a delayed lease replay for the full duration it promises', async () => {
      const { queue } = t.services;
      await enqueue();
      const request = { nodeId: 'n1', requestId: 'lost-answer' };
      const first = await queue.lease(request);
      assert.ok(first);
      t.clock.advance(LEASE_MS - 1);
      const replay = await queue.lease(request);
      assert.equal(replay?.leaseToken, first.leaseToken);
      assert.equal(replay.leaseTtlMs, LEASE_MS);
      t.clock.advance(LEASE_MS - 1);
      const early = await queue.reclaimExpired();
      assert.deepEqual(early.requeued, []);
    });

    for (const interval of [10_000, 40_000]) {
      it(`reclaims a lease when replies keep getting lost every ${interval} ms`, async () => {
        const { queue } = t.services;
        const { id } = await enqueue();
        const request = { nodeId: 'n1', requestId: 'lost-answer' };
        const first = await queue.lease(request);
        assert.ok(first);
        let expiry = t.clock.now() + LEASE_MS;
        for (
          let elapsed = interval;
          elapsed <= 2 * LEASE_MS;
          elapsed += interval
        ) {
          t.clock.advance(interval);
          const replay = await queue.lease(request);
          if (elapsed < LEASE_MS) {
            assert.equal(replay?.leaseToken, first.leaseToken);
            expiry = t.clock.now() + LEASE_MS;
            assert.equal(replay.leaseExpiresAt, expiry);
          } else {
            assert.equal(replay, null);
          }
          const result = await queue.reclaimExpired();
          if (t.clock.now() > expiry) {
            assert.deepEqual(result.requeued, [id]);
            const job = await t.services.jobs.get(id);
            assert.equal(job.attempts, 0);
            return;
          }
          assert.deepEqual(result.requeued, []);
        }
        assert.fail('lost replies kept the lease alive');
      });
    }

    it('keeps the only attempt, and ends a job that brings its nodes down', async () => {
      await enqueue();
      for (const node of ['n1', 'n2', 'n3']) {
        const job = await lose(node);
        assert.equal(job.state, 'queued');
        assert.equal(job.attempts, 0);
        assert.equal(job.failureKind, 'connection');
        t.clock.advance(BACKOFF_MS);
      }
      const reasons = t
        .eventsOf('job.requeued')
        .map(({ data }) => data?.reason);
      assert.deepEqual(reasons, ['connection', 'connection', 'connection']);

      const ended = await lose('n4');
      assert.equal(ended.state, 'parked');
      assert.equal(ended.attempts, 1);
      assert.equal(ended.metadata.parkReason, 'attempts');
      assert.equal(ended.error, 'A node lost its connection');
      t.clock.advance(24 * 60 * 60_000);
      const next = await t.services.queue.lease({ nodeId: 'n5' });
      assert.equal(next, null);
    });

    it('takes the word of a node that it restarted', async () => {
      await enqueue();
      const { id, leaseToken } = await start('n1');
      const job = await t.services.queue.fail(id, leaseToken, {
        kind: 'connection',
        error: 'the process of this job ended without a result',
      });
      assert.equal(job.state, 'queued');
      assert.equal(job.attempts, 0);
    });

    it('counts what the work did, whatever its error says', async () => {
      const kinds = /** @type {const} */ ([
        undefined,
        'process',
        'timeout',
        'memory',
      ]);
      for (const kind of kinds) {
        await enqueue();
        const { id, leaseToken } = await start('n1');
        const job = await t.services.queue.fail(id, leaseToken, {
          kind,
          error: 'build-1 lost its connection',
        });
        assert.equal(job.state, 'parked', kind);
        assert.equal(job.attempts, 1);
      }
    });

    it('leaves the jobs of the merge queue to its own retries', async () => {
      await t.services.queue.enqueue(
        { project, title: 'Checks', prompt: 'x', maxAttempts: 1 },
        { by: 'merge-queue' }
      );
      const job = await lose('n1');
      assert.equal(job.state, 'parked');
      assert.equal(job.attempts, 1);
    });

    it('counts from zero once a person resumes it, but not for the review loop', async () => {
      const { queue } = t.services;
      const { id } = await enqueue({ metadata: { lostOn: ['x', 'x', 'x'] } });
      await lose('n1');
      const parked = await queue.park(id, by);
      assert.deepEqual(parked.metadata.lostOn, ['n1']);
      const kept = await queue.retry(id, { by: 'review-autopilot' });
      assert.deepEqual(kept.metadata.lostOn, ['n1']);
      await queue.park(id, by);
      const resumed = await queue.resume(id, by);
      assert.equal(resumed.metadata.lostOn, undefined);
    });

    it('prefers another node after two losses on the same one', async () => {
      await register('n1');
      await register('n2');
      await enqueue();
      await lose('n1');
      t.clock.advance(BACKOFF_MS);
      await lose('n1');
      t.clock.advance(BACKOFF_MS);
      await register('n1');
      await register('n2');
      const again = await t.services.queue.lease({ nodeId: 'n1' });
      assert.equal(again, null);
      await start('n2');
    });

    it('goes back to the node when no other one can take the job', async () => {
      await register('n1', ['big']);
      await register('n2');
      await register('n3', ['big']);
      await register('n4', ['big']);
      await t.services.nodes.setDraining('n4', true, by);
      await enqueue({ labels: ['big'] });
      const request = { nodeId: 'n1', labels: ['big'] };
      for (let i = 0; i < 2; i++) {
        const leased = await t.services.queue.lease(request);
        assert.ok(leased);
        t.clock.advance(LEASE_MS + 1);
        await t.services.queue.reclaimExpired();
        t.clock.advance(BACKOFF_MS);
      }
      // Without a sign of life from n3, only n1 has the label.
      for (const id of ['n1', 'n2', 'n4']) {
        await t.services.nodes.heartbeat(id);
      }
      const leased = await t.services.queue.lease(request);
      assert.ok(leased);
    });

    it('prefers another node also when the review loop retries it', async () => {
      const { queue } = t.services;
      const { id } = await enqueue({ metadata: {} });
      await lose('n1');
      t.clock.advance(BACKOFF_MS);
      await lose('n1');
      await queue.park(id, by);
      await queue.retry(id, { by: 'review-autopilot' });
      await register('n1');
      await register('n2');
      const again = await queue.lease({ nodeId: 'n1' });
      assert.equal(again, null);
      await start('n2');
    });

    it('does not wait for a satellite with a job of a file project', async () => {
      await t.store.run("UPDATE projects SET source_kind = 'sftp'");
      await enqueue();
      await lose('n1');
      t.clock.advance(BACKOFF_MS);
      await lose('n1');
      t.clock.advance(BACKOFF_MS);
      await register('n1');
      await t.services.nodes.register({
        id: 's1',
        name: 's1',
        role: 'satellite',
        version: '1',
      });
      await start('n1');
    });

    it('keeps a node working beside a job whose project is gone', async () => {
      await register('n2');
      await enqueue();
      await lose('n1');
      t.clock.advance(BACKOFF_MS);
      await lose('n1');
      t.clock.advance(BACKOFF_MS);
      await t.services.nodes.heartbeat('n2');
      await t.store.run('DELETE FROM projects');
      const other = await createProject(t.services, 'other');
      const { id } = await enqueue({ project: other.id });
      const leased = await start('n1');
      assert.equal(leased.id, id);
    });

    it('waits only a while for a node that stays busy', async () => {
      await register('n2');
      await enqueue();
      await lose('n1');
      t.clock.advance(BACKOFF_MS);
      await lose('n1');
      t.clock.advance(BACKOFF_MS + 4 * 60_000);
      await t.services.nodes.heartbeat('n2');
      const early = await t.services.queue.lease({ nodeId: 'n1' });
      assert.equal(early, null);
      t.clock.advance(60_000);
      await t.services.nodes.heartbeat('n2');
      await start('n1');
    });

    for (const [name, end] of /** @type {const} */ ([
      ['cancelled', 'gave up'],
      ['cleared', 'queue cleared by tester'],
    ])) {
      it(`keeps the error and end of a parked job that is ${name}`, async () => {
        const { queue, jobs } = t.services;
        const { id: parentId } = await enqueue();
        const { id } = await enqueue({ parentId, priority: 1 });
        const { leaseToken } = await start('n1');
        const parked = await queue.fail(id, leaseToken, { error: 'exit 3' });
        assert.equal(parked.state, 'parked');
        t.clock.advance(60_000);
        if (name === 'cancelled') {
          await queue.cancel(id, { ...by, reason: end });
        } else {
          await queue.clear({ state: 'parked' }, by);
        }
        const job = await jobs.get(id);
        assert.equal(job.state, 'cancelled');
        assert.equal(job.error, 'exit 3');
        assert.equal(job.finishedAt, parked.finishedAt);
        const listed = await queue.list({ state: 'cancelled' });
        const [summary] = viewJobs(listed, 'summary');
        const parent = await jobs.get(parentId);
        assert.equal(summary?.cancelledAt, t.clock.now());
        assert.equal(parent.children?.[0]?.cancelledAt, t.clock.now());
        assert.deepEqual(job.metadata.cancelled, {
          at: t.clock.now(),
          reason: end,
        });
        const resumed = await queue.resume(id, by);
        assert.equal(resumed.metadata.cancelled, undefined);
        assert.equal(resumed.error, null);
      });
    }

    it('drops the cancel an older node left on a job it queued again', async () => {
      const { queue, jobs } = t.services;
      const { id } = await enqueue();
      const first = await start('n1');
      await queue.fail(id, first.leaseToken, { error: 'exit 3' });
      await queue.cancel(id, { ...by, reason: 'gave up' });
      const { metadata } = await jobs.get(id);
      assert.equal(metadata.cancelled.reason, 'gave up');
      await queue.resume(id, by);
      await t.store.run('UPDATE jobs SET metadata = ? WHERE id = ?', [
        JSON.stringify(metadata),
        id,
      ]);
      t.clock.advance(1000);
      await start('n1');
      const running = await jobs.get(id);
      assert.equal(running.metadata.cancelled, undefined);
      const again = await queue.cancel(id, { ...by, reason: 'too slow' });
      assert.equal(again.error, 'too slow');
      assert.equal(again.metadata.cancelled, undefined);
    });

    it('gives a job that was only held the time and reason of its cancel', async () => {
      const { id } = await enqueue();
      await t.services.queue.park(id, by);
      t.clock.advance(1000);
      const job = await t.services.queue.cancel(id, by);
      assert.equal(job.error, 'cancelled by tester');
      assert.equal(job.finishedAt, t.clock.now());
    });
  });
}
