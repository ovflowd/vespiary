import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { memoryCommand } from '#api/routes/memories.mjs';
import { holdAfter } from '#test/hold-after.mjs';
import { meet } from '#test/meet.mjs';
import { approved, changes, finish, head, next, setup } from '#test/review.mjs';
import {
  addOwner,
  createProject,
  createTestServices,
} from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { BATCH } from '../review/followup-jobs.mjs';

/** @import { Job } from '../types.d.ts' */
/** @import { Bug } from '../review/followup-noticed.mjs' */
/** @import { TestServices } from '#test/types.d.ts' */

const by = { by: 'tester' };
const all = { projects: null, private: true };
const JOB = 'SELECT * FROM jobs WHERE id = ?';
const PROJECT = 'SELECT id FROM projects WHERE id';

/** @param {string} symbol - Place
 * @returns {Bug} A bug there */
const bug = symbol => ({
  file: 'src/queue.mjs',
  symbol,
  line: 3,
  class: 'logic',
  severity: 'medium',
  problem: `${symbol} returns the newest entry`,
});

/**
 * @param {Promise<unknown>[]} running - Both changes
 * @returns {Promise<(string | undefined)[]>} The code of each that failed
 */
const codes = async running => {
  const ended = await Promise.allSettled(running);

  return ended.map(one =>
    one.status === 'rejected' ? (one.reason.code ?? one.reason) : undefined
  );
};

for (const driver of DRIVERS) {
  describe(`locks in one order (${driver})`, () => {
    /** @type {TestServices} */
    let t;
    beforeEach(async () => {
      t = await createTestServices({ driver });
    });
    afterEach(() => t.cleanup());

    /** @param {Record<string, unknown>} [input] - What is special about it
     * @returns {Promise<Job>} A queued job */
    const queued = input =>
      t.services.queue.enqueue(
        { project: 'demo', title: 'Work', prompt: 'Work', ...input },
        by
      );

    it('saves a long memory change while the audit log is written', async context => {
      const { audit } = t.services;
      const admin = /** @type {const} */ ({
        actor: 'cli',
        role: 'admin',
        via: 'socket',
      });
      const targets = [];
      for (const title of ['One', 'Two']) {
        const { ids } = /** @type {any} */ (
          await memoryCommand(t.services, admin, {
            action: 'create',
            scope: 'shared',
            title,
            body: `${title} body`,
          })
        );
        const { items } = /** @type {any} */ (
          await memoryCommand(t.services, admin, {
            action: 'list',
            id: ids[0],
          })
        );
        targets.push({ id: ids[0], revision: items[0].revision });
      }

      const outside = AsyncLocalStorage.snapshot();
      /** @type {Promise<unknown>[]} */
      const others = [];
      let deletes = 0;
      const { run } = t.store;
      context.mock.method(
        t.store,
        'run',
        async (/** @type {string} */ sql, /** @type {any[]} */ params = []) => {
          // The second note of each attempt: after the first one's entry.
          if (sql.startsWith('DELETE FROM memories ') && ++deletes % 2 === 0) {
            const other = outside(() =>
              audit.record({ actor: 'b', via: 'web', action: 'auth.login' })
            );
            others.push(other);
            await Promise.race([other, sleep(300)]);
          }

          return run(sql, params);
        }
      );

      await memoryCommand(t.services, admin, { action: 'delete', targets });
      await Promise.all(others);
      const logins = await audit.list({ actor: 'b' });

      assert.equal(logins.length, 1);
    });

    it('stops a paused review loop while its fix completes', async context => {
      const { queue, reviews, jobs } = t.services;
      const root = await setup(t);
      await reviews.tick();
      await finish(t, changes);
      await reviews.tick();
      const fix = await queue.lease({ nodeId: 'node' });
      assert.ok(fix);
      await reviews.control(root.id, 'pause');

      meet(context, t.store, [
        [JOB, root.id],
        [JOB, fix.id],
      ]);
      const [stopped, completed] = await codes([
        reviews.control(root.id, 'cancel'),
        queue.complete(fix.id, fix.leaseToken, {
          resultSummary: 'done',
          metadata: { commit: next, branch: 'topic', pushed: true },
        }),
      ]);
      const { autopilot } = await jobs.get(root.id);

      assert.equal(stopped, undefined);
      // Whoever comes second may find the fix cancelled.
      assert.ok([undefined, 'E_CONFLICT'].includes(completed), completed);
      assert.equal(autopilot?.status, 'stopped');
    });

    it('queues a review while another one of the work is resumed', async context => {
      const { queue, jobs } = t.services;
      await createProject(t.services);
      const work = await queued();
      const review = { kind: 'review', mode: 'ro', parentId: work.id };
      const first = await queued(review);
      await queue.cancel(first.id, by);

      meet(context, t.store, [
        [driver === 'postgres' ? "'vespiary.review:'" : JOB],
        [driver === 'postgres' ? 'FROM jobs WHERE id=? FOR' : JOB, work.id],
      ]);
      const ended = await codes([
        queued({ ...review, title: 'Second' }),
        queue.resume(first.id, by),
      ]);
      const waiting = await jobs.list({ state: 'queued' });

      assert.deepEqual(ended, [undefined, undefined]);
      assert.equal(waiting.length, 3);
    });

    it('releases a held review while somebody resumes it', async context => {
      const { approvals, queue, runners, jobs } = t.services;
      await addOwner(t, 'p_1');
      await createProject(t.services);
      const work = await queued();
      const { job, approvalRef } = await runners.holdJob(
        {
          project: 'demo',
          title: 'Review',
          prompt: 'Review',
          kind: 'review',
          mode: 'ro',
          parentId: work.id,
        },
        by,
        { requestIds: [], timeoutSec: 3600 }
      );
      const approval = await approvals.get(approvalRef);
      await approvals.decide(approval.id, {
        approve: true,
        by: 'person:p_1',
        principal: 'p_1',
        roles: ['owner'],
        via: 'web',
      });

      meet(context, t.store, [
        [JOB, job.id],
        ['FROM jobs WHERE id=?', work.id],
      ]);
      const [settled, resumed] = await codes([
        runners.settleHeldJobs(),
        queue.resume(job.id, by),
      ]);
      const { state } = await jobs.get(job.id);

      assert.equal(settled, undefined);
      // Before the approval counts, or after it was queued.
      assert.ok(['E_FORBIDDEN', 'E_CONFLICT'].includes(resumed ?? ''), resumed);
      assert.equal(state, 'queued');
    });

    for (const what of /** @type {const} */ (['picked', 'a clean-up takes'])) {
      it(`gives a waiting fix the follow-ups ${what} while it is resumed`, async context => {
        const { followups, queue } = t.services;
        const project = await createProject(t.services);
        const add = (/** @type {string} */ symbol) =>
          followups.add({
            project,
            job: null,
            rule: 'noticed',
            bug: bug(symbol),
          });
        const first = await add('Queue.first');
        const { jobId } = await followups.queueJob(all, [first.id], by);
        const second = await add('Queue.second');
        await queue.park(jobId, by);

        meet(context, t.store, [
          [PROJECT, project.id],
          [JOB, jobId],
        ]);
        const [taken, resumed] = await codes([
          what === 'picked'
            ? followups.queueJob(all, [second.id], by)
            : followups.cleanUp(all, project.id, by),
          queue.resume(jobId, by),
        ]);

        assert.equal(resumed, undefined);
        // It joins the fix that waits, and none without a branch.
        assert.ok([undefined, 'E_CONFLICT'].includes(taken), taken);
      });
    }

    it('gives follow-ups to one of the jobs asked for at once', async context => {
      const { followups, jobs } = t.services;
      const project = await createProject(t.services);
      const { id } = await followups.add({
        project,
        job: null,
        rule: 'noticed',
        bug: bug('Queue.first'),
      });

      meet(context, t.store, [
        ['FROM review_followups', id],
        ['FROM review_followups', id],
      ]);
      const ended = await codes([
        followups.queueJob(all, [id], by),
        followups.queueJob(all, [id], by),
      ]);
      const made = await jobs.list({});

      assert.deepEqual(ended.toSorted(), ['E_CONFLICT', undefined]);
      assert.equal(made.length, 1);
    });

    it('puts two follow-ups picked at once for one function into one job', async context => {
      const { followups, jobs } = t.services;
      const project = await createProject(t.services);
      const ids = [];
      for (const symbol of ['Queue.first', 'Queue.second']) {
        const { id } = await followups.add({
          project,
          job: null,
          rule: 'noticed',
          bug: bug(symbol),
        });
        ids.push(id);
      }

      // Both look for a job that waits already.
      meet(context, t.store, [
        ['j.followup_fix=1 ORDER BY'],
        ['j.followup_fix=1 ORDER BY'],
      ]);
      const ended = await codes(
        ids.map(id => followups.queueJob(all, [id], by))
      );
      const made = await jobs.list({});

      assert.deepEqual(ended, [undefined, undefined]);
      assert.equal(made.length, 1);
    });

    it('starts one of two clean-ups asked for at once', async context => {
      const { followups } = t.services;
      const project = await createProject(t.services);
      // Enough for two jobs, as one cannot take all.
      for (let index = 0; index <= BATCH; index++) {
        await followups.add({
          project,
          job: null,
          rule: 'noticed',
          bug: bug(`Queue${index}.first`),
        });
      }

      meet(context, t.store, [['FROM kv WHERE'], ['FROM kv WHERE']]);
      const ended = await codes([
        followups.cleanUp(all, project.id, by),
        followups.cleanUp(all, project.id, by),
      ]);

      assert.deepEqual(ended.toSorted(), ['E_CONFLICT', undefined]);
    });

    for (const [how, change] of [
      ['reported anew', 'seen_at=seen_at+1'],
      ['made private', 'private_context=1'],
    ]) {
      it(`quotes no follow-up that was ${how} meanwhile`, async context => {
        const { followups, jobs } = t.services;
        const project = await createProject(t.services);
        const { id } = await followups.add({
          project,
          job: null,
          rule: 'noticed',
          bug: bug('Queue.first'),
        });
        let reported = false;
        const { run } = t.store;
        context.mock.method(
          t.store,
          'run',
          async (/** @type {Parameters<typeof run>} */ ...args) => {
            if (args[0].includes('INSERT INTO jobs') && !reported) {
              reported = true;
              // Plays a review that commits now: only PostgreSQL lets it in.
              await run(`UPDATE review_followups SET ${change} WHERE id=?`, [
                id,
              ]);
            }
            return run(...args);
          }
        );

        await assert.rejects(followups.queueJob(all, [id], by), {
          code: 'E_CONFLICT',
        });
        const made = await jobs.list({});
        assert.deepEqual(made, []);
      });
    }

    it('moves two jobs at once when all have one rank', async context => {
      const { queue, jobs } = t.services;
      await createProject(t.services);
      const made = [];
      for (let i = 0; i < 4; i++) {
        const job = await queued();
        made.push(job.id);
      }
      await t.store.run('UPDATE jobs SET rank = 1');
      const [, second, third] = made;

      meet(context, t.store, [
        [JOB, second],
        [JOB, third],
      ]);
      const ended = await codes([
        queue.move(second, 'down', by),
        queue.move(third, 'up', by),
      ]);
      const rows = await jobs.list({ state: 'queued' });

      assert.deepEqual(ended, [undefined, undefined]);
      assert.equal(new Set(rows.map(row => row.rank)).size, 4);
    });

    for (const what of /** @type {const} */ (['picked', 'cleaned up'])) {
      it(`queues a review of approved work while follow-ups are ${what}`, async context => {
        const { followups, queue, reviews } = t.services;
        const root = await setup(t);
        await reviews.tick();
        await finish(t, approved);
        await reviews.tick();
        const project = await t.services.projects.get('demo');
        const { id } = await followups.add({
          project,
          job: null,
          rule: 'noticed',
          bug: bug('Queue.first'),
        });

        // The review ends the approval, which goes into the audit log.
        meet(context, t.store, [
          ['INSERT INTO audit', 'review.transition'],
          [PROJECT, project.id],
        ]);
        const ended = await codes([
          queue.enqueue(
            {
              project: project.id,
              title: 'Review',
              prompt: 'Review',
              kind: 'review',
              mode: 'ro',
              parentId: root.id,
            },
            by
          ),
          what === 'picked'
            ? followups.queueJob(all, [id], by)
            : followups.cleanUp(all, project.id, by),
        ]);

        assert.deepEqual(ended, [undefined, undefined]);
      });
    }

    it('lets a cancel and a branch that moved both count', async context => {
      const { reviews, jobs } = t.services;
      const checkout = { commit: head, pushed: true };
      const root = await setup(t, {}, 'topic', { checkout });
      await reviews.tick();
      const cancelled = holdAfter(
        context,
        t.store,
        sql => sql.includes("'pending') ORDER BY id"),
        () => reviews.control(root.id, 'cancel')
      );
      await reviews.observe(String(root.projectId), 'topic', next);
      const { status } = await cancelled;
      const { autopilot } = await jobs.get(root.id);

      // A cancel that was answered with a yes is not undone by the other one.
      assert.equal(
        autopilot?.status,
        status === 'fulfilled' ? 'stopped' : 'superseded'
      );
    });

    it('judges follow-ups while another one is reported', async context => {
      const { followups } = t.services;
      const project = await createProject(t.services);
      const add = (/** @type {string} */ symbol) =>
        followups.add({
          project,
          job: null,
          rule: 'noticed',
          bug: bug(symbol),
        });
      for (const [index, symbol] of ['One.a', 'Two.a', 'Three.a'].entries()) {
        const { id } = await add(symbol);
        // The first one in the table is judged last.
        await t.store.run(
          'UPDATE review_followups SET checked_at = ? WHERE id = ?',
          [10 - index, id]
        );
      }
      const reported = holdAfter(
        context,
        t.store,
        sql => sql.startsWith('UPDATE review_followups SET checked_at'),
        () => add('Four.a')
      );
      await followups.tick();
      const ended = await reported;

      assert.equal(ended.status, 'fulfilled');
    });

    it('makes room for a move while somebody holds two of the jobs', async () => {
      const { queue, jobs } = t.services;
      await createProject(t.services);
      const made = [];
      for (let i = 0; i < 4; i++) {
        const job = await queued();
        made.push(job.id);
      }
      await t.store.run('UPDATE jobs SET rank = 1');
      const [first, second, third, last] = made;
      const held = Promise.withResolvers();
      // As a lease does: it skips what is locked, then claims another one.
      const holding = t.store.tx(async () => {
        await t.store.run('UPDATE jobs SET title = title WHERE id = ?', [last]);
        held.resolve(undefined);
        await sleep(400);
        await t.store.run('UPDATE jobs SET title = title WHERE id = ?', [
          first,
        ]);
      });
      await held.promise;
      const ended = await codes([queue.move(second, 'down', by), holding]);
      const rows = await jobs.list({ state: 'queued' });

      assert.deepEqual(ended, [undefined, undefined]);
      const order = rows
        .toSorted((a, b) => Number(a.rank) - Number(b.rank))
        .map(({ id }) => id);
      assert.deepEqual(order, [first, third, second, last]);
    });

    it('stores the first passkey while a setup code is made', async context => {
      const { webSessions } = t.services;
      await webSessions.createSetupCode();

      meet(context, t.store, [
        [
          'INSERT INTO setup_state (id, completed, setup_code_hash, setup_code_expires_at) VALUES (1, 1',
        ],
        [
          driver === 'postgres'
            ? 'vespiary.people'
            : 'SELECT * FROM setup_state WHERE id = 1',
        ],
      ]);
      const ended = await codes([
        webSessions.addFirstPasskey({
          credential: {
            id: 'key',
            userLabel: 'key',
            publicKey: new Uint8Array([1]),
          },
          person: { name: 'Ana' },
        }),
        webSessions.createSetupCode(),
      ]);
      const { completed } = await webSessions.setupState();

      assert.deepEqual(ended, [undefined, undefined]);
      assert.equal(completed, true);
    });
  });
}
