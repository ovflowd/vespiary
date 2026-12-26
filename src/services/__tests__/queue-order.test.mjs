import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createProject } from '#test/services.mjs';

import { leavesDrafts } from '../job-model.mjs';
import { by, queueSuite } from './queue-fixture.mjs';

/** @import { createTestServices } from '#test/services.mjs' */
/** @import { Project } from '../types.d.ts' */

/** @type {Awaited<ReturnType<typeof createTestServices>>} */
let t;
/** @type {Project} */
let project;

queueSuite(
  (enqueue, expectOrder) => {
    it('orders by priority, then rank, then creation', async () => {
      await enqueue('a');
      await enqueue('b');
      await enqueue('urgent', { priority: 5 });
      await enqueue('c');
      await enqueue('low', { priority: -1 });
      await expectOrder(['urgent', 'a', 'b', 'c', 'low']);
      const listed = await t.services.queue.list({ state: 'queued' });
      assert.deepEqual(
        listed.map(job => job.position),
        [1, 2, 3, 4, 5]
      );
    });

    it('lists held jobs first, then queued ones in run order, then parked ones', async () => {
      const leased = await enqueue('leased', { priority: -5 });
      await t.services.queue.lease({ nodeId: 'n1' });
      const held = await enqueue('held', { priority: 50 });
      await t.services.queue.park(held.id, by);
      await enqueue('normal');
      await enqueue('urgent', { priority: 10 });
      const listed = await t.services.queue.list();
      assert.deepEqual(
        listed.map(job => [job.title, job.state, job.position]),
        [
          ['leased', 'leased', undefined],
          ['urgent', 'queued', 1],
          ['normal', 'queued', 2],
          ['held', 'parked', undefined],
        ]
      );
      assert.equal(listed[0]?.id, leased.id);
    });

    it('searches the queue and keeps the positions of the whole queue', async () => {
      for (const title of ['lint', 'Build docs', 'test', 'build site']) {
        await enqueue(title);
      }

      const found = await t.services.queue.list({ q: 'BUILD' });
      assert.deepEqual(
        found.map(job => [job.title, job.position]),
        [
          ['Build docs', 2],
          ['build site', 4],
        ]
      );
    });

    it('notes who writes the final commits, and how far they are, for one lease', async () => {
      const { queue, jobs, nodes } = t.services;
      await nodes.register({
        id: 'sat',
        name: 'sat',
        role: 'satellite',
        version: '1',
      });
      const forged = { finalCommits: { node: 'sat', commit: 'x' } };
      const { id } = await enqueue('work', { metadata: forged });
      const own = await queue.lease({ nodeId: 'n1' });
      assert.ok(own);
      assert.deepEqual(own.metadata.finalCommits, { node: 'n1' });
      assert.equal(leavesDrafts(own), true);
      const commit = 'a'.repeat(40);
      const others = ['b'.repeat(40)];
      await queue.recordFinalCommit(id, own.leaseToken, {
        commit: 'x',
        others,
      });
      await queue.recordFinalCommit(id, own.leaseToken, { commit });
      await assert.rejects(
        queue.recordFinalCommit(id, 'old', { commit: 'b' }),
        { code: 'E_CONFLICT' }
      );
      await queue.fail(id, own.leaseToken, { error: 'crash' });
      t.clock.advance(60_000);
      const away = await queue.lease({ nodeId: 'sat', noFileProjects: true });
      assert.ok(away);
      assert.equal(leavesDrafts(away), false);
      await queue.fail(id, away.leaseToken, { error: 'crash' });
      t.clock.advance(60_000);
      const back = await queue.lease({ nodeId: 'n2' });
      assert.ok(back);
      assert.deepEqual(back.metadata.finalCommits, {
        node: 'n2',
        commit,
        others,
      });
      await queue.complete(id, back.leaseToken, { metadata: { commit } });
      const done = await jobs.get(id);
      // Only another attempt reads the other branches.
      assert.deepEqual(done.metadata.finalCommits, { node: 'n2', commit });
      await enqueue('look', { mode: 'ro' });
      const reading = await queue.lease({ nodeId: 'n1' });
      assert.equal(reading?.metadata.finalCommits, undefined);
    });

    it('moves jobs up, down, to the top and to the bottom', async () => {
      const a = await enqueue('a');
      const b = await enqueue('b');
      const c = await enqueue('c');
      await t.services.queue.move(c.id, 'up', by);
      await expectOrder(['a', 'c', 'b']);
      await t.services.queue.move(c.id, 'top', by);
      await expectOrder(['c', 'a', 'b']);
      await t.services.queue.move(c.id, 'bottom', by);
      await expectOrder(['a', 'b', 'c']);
      await t.services.queue.move(a.id, 'down', by);
      await expectOrder(['b', 'a', 'c']);
      await t.services.queue.move(b.id, 'up', by);
      await expectOrder(['b', 'a', 'c']);
      const moved = t.eventsOf('job.moved');
      assert.equal(moved.length, 4);
      assert.equal(moved[0]?.data.to, 'up');
    });

    it('takes the neighbour priority when a move crosses a priority boundary', async () => {
      await enqueue('high', { priority: 10 });
      const normal = await enqueue('normal');
      const low = await enqueue('low', { priority: -5 });
      const up = await t.services.queue.move(normal.id, 'up', by);
      assert.equal(up.priority, 10);
      await expectOrder(['normal', 'high', 'low']);
      const down = await t.services.queue.move(normal.id, 'bottom', by);
      assert.equal(down.priority, -5);
      await expectOrder(['high', 'low', 'normal']);
      await t.services.queue.move(low.id, 'down', by);
      await expectOrder(['high', 'normal', 'low']);
    });

    it('renumbers ranks when the gap between neighbours runs out', async () => {
      const jobs = [];
      for (const title of ['a', 'b', 'c']) {
        const job = await enqueue(title);
        jobs.push(job);
      }
      const last = /** @type {(typeof jobs)[number]} */ (jobs.at(-1));
      // Repeatedly squeezing the last job between the first two halves the gap
      // each time.
      for (let i = 0; i < 60; i++) {
        await t.services.queue.move(last.id, 'top', by);
        await t.services.queue.move(last.id, 'down', by);
      }
      await expectOrder(['a', 'c', 'b']);
      const listed = await t.services.queue.list({ state: 'queued' });
      const ranks = listed.map(job => job.rank);
      assert.ok(
        ranks[1] - ranks[0] > 1e-6 && ranks[2] - ranks[1] > 1e-6,
        String(ranks)
      );
    });

    it('refuses to move or re-prioritise jobs that are not queued', async () => {
      const job = await enqueue('a');
      await t.services.queue.cancel(job.id, by);
      await assert.rejects(t.services.queue.move(job.id, 'up', by), {
        code: 'E_CONFLICT',
      });
      await assert.rejects(t.services.queue.setPriority(job.id, 3, by), {
        code: 'E_CONFLICT',
      });
      await assert.rejects(
        t.services.queue.move(job.id, /** @type {any} */ ('sideways'), by),
        { code: 'E_INVALID' }
      );
    });

    it('sets priority and places the job at the end of its new priority', async () => {
      await enqueue('x', { priority: 3 });
      const a = await enqueue('a');
      await enqueue('b');
      const updated = await t.services.queue.setPriority(a.id, 3, by);
      assert.equal(updated.priority, 3);
      await expectOrder(['x', 'a', 'b']);
      await assert.rejects(t.services.queue.setPriority(a.id, 5000, by), {
        code: 'E_INVALID',
      });
    });

    it('seeks past the saved queue position after reprioritization and removal', async () => {
      const first = await enqueue('first', { priority: 5 });
      const second = await enqueue('second');
      const queue = t.services.queue;
      const head = await queue.page({ limit: 1 });
      assert.ok(head.next);
      const forged = Buffer.from(head.next, 'base64url');
      forged.writeUInt8(forged.readUInt8() ^ 1);
      await assert.rejects(
        queue.page({ after: forged.toString('base64url') }),
        { code: 'E_INVALID_CONTINUATION' }
      );
      const query = { after: head.next, limit: 1 };
      await queue.setPriority(first.id, -1, by);
      const moved = await queue.page(query);
      assert.equal(moved.jobs[0]?.id, second.id);
      await queue.cancel(first.id, by);
      const removed = await queue.page(query);
      assert.equal(removed.jobs[0]?.id, second.id);
      assert.equal(removed.next, null);
      await assert.rejects(queue.page({ after: 'bad!' }), {
        code: 'E_INVALID_CONTINUATION',
      });
    });

    it('keeps the filtered queue counts when a later page becomes empty', async () => {
      await enqueue('build first', { priority: 5 });
      const second = await enqueue('build second');
      await enqueue('lint');
      const { queue } = t.services;
      const query = { q: 'build', limit: 1 };
      const head = await queue.page(query);
      assert.ok(head.next);
      await queue.cancel(second.id, by);
      const page = await queue.page({ ...query, after: head.next });
      assert.deepEqual(page, { jobs: [], total: 1, waiting: 1, next: null });
    });

    it('clears queued jobs, optionally of one project only', async () => {
      const other = await createProject(t.services, 'other');
      await enqueue('a');
      await enqueue('b');
      const keep = await t.services.queue.enqueue(
        { project: other.id, title: 'c', prompt: 'p' },
        by
      );
      const leased = await t.services.queue.lease({ nodeId: 'n1' });
      assert.ok(leased);
      const result = await t.services.queue.clear(
        { project: project.name },
        by
      );
      assert.equal(result.cancelled, 1);
      await expectOrder(['c']);
      const stillLeased = await t.services.jobs.get(leased.id);
      assert.equal(stillLeased.state, 'leased');
      const [cleared] = t.eventsOf('queue.cleared');
      assert.equal(cleared?.data.count, 1);
      const all = await t.services.queue.clear({}, by);
      assert.deepEqual(all.ids, [keep.id]);
    });
  },
  (services, testProject) => {
    t = services;
    project = testProject;
  }
);
