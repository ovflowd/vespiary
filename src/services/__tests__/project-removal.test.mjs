import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { lockProject } from '#services/queue/rows.mjs';
import { overlap } from '#test/overlap.mjs';
import { createProject, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';
import { waitUntil } from '#test/wait.mjs';

const by = { by: 'tester' };
const work = { project: 'demo', title: 'job', prompt: 'do' };

for (const driver of DRIVERS) {
  describe(`jobs beside the removal of their project (${driver})`, () => {
    it('refuses a job queued while the project is removed', async () => {
      await using t = await createTestServices({ driver });
      const { projects, queue } = t.services;
      const { id } = await createProject(t.services);

      const outcome = await overlap(
        t,
        () => projects.remove(id),
        () => queue.enqueue(work, by)
      );

      assert.match(String(outcome.reason?.message), /not found/);
      const jobs = await queue.list({});
      assert.deepEqual(jobs, []);
    });

    it('keeps a project that gets a job while it is removed', async () => {
      await using t = await createTestServices({ driver });
      const { projects, queue } = t.services;
      const { id } = await createProject(t.services);

      const outcome = await overlap(
        t,
        () => queue.enqueue(work, by),
        () => projects.remove(id)
      );

      assert.match(String(outcome.reason?.message), /active job/);
    });

    it(
      'queues a review of a job while that job is retried',
      { skip: driver !== 'postgres' },
      async () => {
        await using t = await createTestServices({ driver });
        const { kv, queue } = t.services;
        const { id } = await createProject(t.services);
        const job = await queue.enqueue(work, by);
        await queue.cancel(job.id, by);
        /** @param {number} holder @param {number} other
         * @returns {Promise<number>} A session that waits for one of them */
        const blockedBy = async (holder, other) => {
          /** @type {any} */
          let row;
          await waitUntil(
            async () => {
              row = await t.store.get(
                `SELECT pid FROM pg_stat_activity WHERE pid <> ?
                 AND (? = ANY(pg_blocking_pids(pid)) OR ? = ANY(pg_blocking_pids(pid)))`,
                [other, holder, other]
              );
              return row;
            },
            { what: 'the request to wait' }
          );
          return Number(row?.pid);
        };
        const held = Promise.withResolvers();
        const release = Promise.withResolvers();
        const holding = kv.transaction(async () => {
          await lockProject(/** @type {any} */ ({ store: t.store }), id);
          const session = await t.store.get('SELECT pg_backend_pid() AS pid');
          held.resolve(session?.pid);
          await release.promise;
        });
        const holder = await held.promise;
        const kind = /** @type {const} */ ('review');
        const review = { ...work, kind, parentId: job.id };
        const requests = [queue.enqueue(review, by)];
        let outcomes;
        try {
          const first = await blockedBy(holder, 0);
          requests.push(queue.retry(job.id, by));
          await blockedBy(holder, first);
        } finally {
          outcomes = Promise.allSettled(requests);
          release.resolve(undefined);
          await holding;
        }

        const settled = await outcomes;

        const errors = settled.map(outcome =>
          outcome.status === 'rejected' ? String(outcome.reason) : ''
        );
        assert.doesNotMatch(errors.join('\n'), /deadlock/);
        assert.equal(settled[0].status, 'fulfilled', errors[0]);
      }
    );

    for (const action of /** @type {const} */ (['resume', 'retry'])) {
      it(`does not ${action} a job of a removed project`, async () => {
        await using t = await createTestServices({ driver });
        const { projects, queue, jobs } = t.services;
        const { id } = await createProject(t.services);
        const job = await queue.enqueue(work, by);
        await queue.park(job.id, by);
        await projects.remove(id);

        await assert.rejects(queue[action](job.id, by), /project .* not found/);

        const after = await jobs.get(job.id);
        assert.equal(after.state, 'parked');
      });
    }

    it('settles the other held jobs past one without a project', async () => {
      await using t = await createTestServices({ driver });
      const { projects, runners, approvals, jobs } = t.services;
      const gone = await createProject(t.services, 'gone');
      await createProject(t.services);
      const hold = { requestIds: [], timeoutSec: 600 };
      const orphan = await runners.holdJob(
        { ...work, project: 'gone' },
        by,
        hold
      );
      const kept = await runners.holdJob(work, by, hold);
      for (const held of [orphan, kept]) {
        await approvals.decide(held.approvalRef, {
          approve: true,
          by: 'owner',
          via: 'socket',
          roles: ['owner'],
          permissions: null,
          passkeyConfirmed: true,
        });
      }
      await projects.remove(gone.id);

      await runners.settleHeldJobs();

      const ended = await jobs.get(orphan.job.id);
      const released = await jobs.get(kept.job.id);
      assert.equal(ended.state, 'cancelled');
      assert.equal(ended.error, 'its project was removed');
      assert.equal(released.state, 'queued');
    });
  });
}
