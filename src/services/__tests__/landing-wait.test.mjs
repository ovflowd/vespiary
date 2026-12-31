import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { LANDING } from '#services/queue/landing-wait.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

/** @import { TestServices } from '#test/types.d.ts' */
/** @import { Job } from '../types.d.ts' */

const by = { by: 'owner' };

/**
 * @param {TestServices['services']} services - The services
 * @returns {Promise<string>} A git project whose default branch is main
 */
const demo = async services => {
  const project = await services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: 'https://example.com/demo.git',
    defaultBranch: 'main',
  });

  return project.id;
};

/**
 * @param {TestServices} t - The services
 * @param {string} title - The job
 * @param {Record<string, unknown>} [more] - Other fields
 * @returns {Promise<Job>} The queued job
 */
const add = (t, title, more) =>
  t.services.queue.enqueue(
    { project: 'demo', title, prompt: 'do', ...more },
    by
  );

/**
 * @param {string} id - Job to wait for
 * @returns {Record<string, unknown>} The fields that ask for it
 */
const wait = id => ({ dependsOn: [id], startAfter: 'landed' });

/**
 * @param {TestServices} t - The services
 * @param {string} id - Job to wait for
 * @param {Record<string, unknown>} [more] - Other fields
 * @returns {Promise<Job>} A job that starts after it has landed
 */
const after = (t, id, more) => add(t, 'next', { ...wait(id), ...more });

/**
 * Ends a job as its node would, with or without a commit.
 *
 * @param {TestServices} t - The services
 * @param {string} id - The job
 * @param {string} [commit] - What it committed
 * @returns {Promise<unknown>} Once stored
 */
const succeed = (t, id, commit) => finish(t, id, commit ? { commit } : {});

/**
 * @param {TestServices} t - The services
 * @param {string} id - The job
 * @param {Record<string, unknown>} metadata - What its node reported
 * @returns {Promise<unknown>} Once stored
 */
const finish = (t, id, metadata) =>
  t.store.run(
    "UPDATE jobs SET state = 'succeeded', attempts = 1, metadata = ? WHERE id = ?",
    [JSON.stringify(metadata), id]
  );

/**
 * @param {TestServices} t - The services
 * @param {string} id - Work the merge queue landed
 * @returns {Promise<unknown>} Once recorded
 */
const land = (t, id) =>
  t.services.audit.record({
    actor: 'merge-queue',
    via: 'merge-queue',
    action: 'merge.landed',
    target: id,
  });

/**
 * @param {TestServices} t - The services
 * @param {string} id - The job
 * @returns {Promise<any>} Its row
 */
const rowOf = (t, id) =>
  t.store.get('SELECT state, followup_wait_for FROM jobs WHERE id = ?', [id]);

/**
 * @param {TestServices} t - The services
 * @returns {Promise<string | undefined>} The job a node gets next
 */
const leased = async t => {
  const job = await t.services.queue.lease({ nodeId: 'n1' });

  return job?.id;
};

for (const driver of DRIVERS) {
  describe(`waiting for a landing (${driver})`, () => {
    /** @type {TestServices} */
    let t;

    beforeEach(async () => {
      t = await createTestServices({ driver });
      await demo(t.services);
    });
    afterEach(() => t.cleanup());

    it('starts a job only once the other work has landed', async () => {
      const first = await add(t, 'first');
      const next = await after(t, first.id, { priority: 5 });
      assert.equal(next.baseRef, 'main');
      assert.equal(next.metadata.startAfter, 'landed');
      const running = await leased(t);
      assert.equal(running, first.id);
      await succeed(t, first.id, 'a'.repeat(40));

      await t.services.queue.releaseLanded();
      // Older members of a cluster read this column and lease it nowhere.
      const waiting = await rowOf(t, next.id);
      assert.equal(waiting.followup_wait_for, LANDING);
      const held = await leased(t);
      assert.equal(held, undefined);

      await land(t, first.id);
      const failed = await t.services.queue.releaseLanded();
      assert.deepEqual(failed, []);
      const started = await leased(t);
      assert.equal(started, next.id);
    });

    it('takes work that changed nothing as landed, and waits for all', async () => {
      const same = await add(t, 'same');
      const other = await add(t, 'other');
      const next = await add(t, 'next', {
        dependsOn: [same.id, other.id],
        startAfter: 'landed',
      });
      await succeed(t, same.id);
      await t.services.queue.releaseLanded();
      const waiting = await rowOf(t, next.id);
      assert.equal(waiting.followup_wait_for, LANDING);

      await succeed(t, other.id);
      await t.services.queue.releaseLanded();
      const free = await rowOf(t, next.id);
      assert.equal(free.followup_wait_for, null);
    });

    it('takes a git job that changed nothing as landed, reviewed or not', async () => {
      const plain = await add(t, 'no review');
      const reviewed = await add(t, 'review loop');
      const jobs = await Promise.all([
        after(t, plain.id),
        after(t, reviewed.id),
      ]);
      // A git job records the commit it started from when it changes nothing.
      const same = { commit: 'a'.repeat(40), baseCommit: 'a'.repeat(40) };

      for (const id of [plain.id, reviewed.id]) {
        await finish(t, id, { ...same, committed: false });
      }

      // The review loop stops at once: there is nothing to review.
      await t.store.run(
        "UPDATE jobs SET review_status = 'stopped' WHERE id = ?",
        [reviewed.id]
      );
      await t.services.queue.releaseLanded();

      for (const { id } of jobs) {
        const free = await rowOf(t, id);
        assert.deepEqual(
          [free.state, free.followup_wait_for],
          ['queued', null]
        );
      }
    });

    it('still waits when only a later round changed nothing', async () => {
      const root = await add(t, 'root');
      const round = await add(t, 'round');
      await t.store.run('UPDATE jobs SET review_root = ? WHERE id = ?', [
        root.id,
        round.id,
      ]);
      const next = await after(t, root.id);
      const commit = 'b'.repeat(40);
      await finish(t, root.id, {
        commit,
        baseCommit: 'a'.repeat(40),
        committed: true,
      });
      await finish(t, round.id, {
        commit,
        baseCommit: commit,
        committed: false,
      });
      await t.services.queue.releaseLanded();

      const waiting = await rowOf(t, next.id);
      assert.equal(waiting.followup_wait_for, LANDING);
    });

    it('follows a later round to the work it belongs to', async () => {
      const root = await add(t, 'root');
      const round = await add(t, 'round');
      await t.store.run('UPDATE jobs SET review_root = ? WHERE id = ?', [
        root.id,
        round.id,
      ]);
      const next = await after(t, round.id);
      await succeed(t, root.id, 'a'.repeat(40));
      await succeed(t, round.id, 'b'.repeat(40));
      await land(t, root.id);
      await t.services.queue.releaseLanded();

      const free = await rowOf(t, next.id);
      assert.equal(free.followup_wait_for, null);
    });

    it('parks what will not land, waits again on resume and starts after cancel and resume', async () => {
      const first = await add(t, 'first');
      const next = await after(t, first.id);
      await succeed(t, first.id, 'a'.repeat(40));
      await t.store.run(
        "UPDATE jobs SET review_status = 'stopped' WHERE id = ?",
        [first.id]
      );
      await t.services.queue.releaseLanded();

      const parked = await t.services.jobs.get(next.id);
      assert.equal(parked.state, 'parked');
      assert.match(String(parked.error), /will not land.*review was stopped/);
      const [event] = t.eventsOf('job.parked');
      assert.equal(event?.data.jobId, next.id);

      await t.services.queue.resume(next.id, by);
      const again = await rowOf(t, next.id);
      assert.equal(again.followup_wait_for, LANDING);

      await t.services.queue.cancel(next.id, by);
      const job = await t.services.queue.resume(next.id, by);
      assert.equal(job.metadata.startAfter, undefined);
      const freed = await leased(t);
      assert.equal(freed, next.id);
    });

    it('parks a job whose other job is gone', async () => {
      const first = await add(t, 'first');
      const next = await after(t, first.id);
      await t.store.run('DELETE FROM jobs WHERE id = ?', [first.id]);
      await t.services.queue.releaseLanded();

      const parked = await t.services.jobs.get(next.id);
      assert.match(String(parked.error), /was deleted/);
    });

    it('says why it waits on the job, without raising a queue hold', async () => {
      const first = await add(t, 'Add the field');
      const next = await after(t, first.id);
      await succeed(t, first.id, 'a'.repeat(40));

      const reason = await t.services.queue.landingWait(next.id);
      assert.equal(reason, '“Add the field” to land');
      const held = await t.services.queue.holds([]);
      assert.equal(held.total, 0);
      const waiting = await t.services.queue.landingWaiting();
      assert.equal(waiting, 1);
    });

    it('waits only for work on its own base branch', async () => {
      const next = await add(t, 'on next', { baseRef: 'next' });
      const main = await add(t, 'on main');

      const same = await after(t, next.id);
      assert.equal(same.baseRef, 'next');
      await assert.rejects(
        after(t, next.id, { baseRef: 'main' }),
        /for the branch next/
      );
      await assert.rejects(
        add(t, 'both', {
          dependsOn: [next.id, main.id],
          startAfter: 'landed',
        }),
        /for the branch main/
      );
      await assert.rejects(
        add(t, 'sub', { parent: main.id, ...wait(next.id) }),
        /for the branch next/
      );
    });

    it('gives a sub-job no branch but its own job’s', async () => {
      await t.services.projects.create({
        name: 'bare',
        sourceKind: 'git',
        source: 'https://example.com/bare.git',
      });
      const bare = { project: 'bare' };
      const parent = await add(t, 'parent', bare);
      const other = await add(t, 'other', { ...bare, baseRef: 'release' });

      await assert.rejects(
        add(t, 'sub', { ...bare, parent: parent.id, ...wait(other.id) }),
        /for the branch release/
      );
    });

    it('refuses a wait that could never end', async () => {
      const first = await add(t, 'first');
      const review = await add(t, 'review', {
        kind: 'review',
        parentId: first.id,
      });

      await assert.rejects(
        add(t, 'bare', { startAfter: 'landed' }),
        /names the jobs/
      );
      await assert.rejects(after(t, review.id), /can land/);
      await assert.rejects(after(t, 'j_missing'), /can land/);
      const forged = await add(t, 'forged', {
        metadata: { startAfter: 'landed' },
      });
      assert.equal(forged.metadata.startAfter, undefined);
    });

    it('waits again when it is run again', async () => {
      const first = await add(t, 'first');
      const next = await after(t, first.id);
      await t.store.run("UPDATE jobs SET state = 'failed' WHERE id = ?", [
        next.id,
      ]);

      const copy = await t.services.queue.rerun(next.id, by);
      const row = await rowOf(t, copy.id);
      assert.equal(row.followup_wait_for, LANDING);
      assert.equal(copy.metadata.startAfter, 'landed');
    });
  });
}

it('starts waiting jobs on the daemon’s timer', async () => {
  await using test = await startTestDaemon({
    intervals: { landingWaitsMs: 20 },
  });
  const project = await test.services.projects.create({
    name: 'p',
    sourceKind: 'path',
    source: '/srv/p',
  });
  const input = { project: project.id, title: 't', prompt: 'x' };
  const first = await test.services.queue.enqueue(input, by);
  const next = await test.services.queue.enqueue(
    { ...input, ...wait(first.id) },
    by
  );
  const released = test.daemon.ctx.events.waitFor(
    'job.updated',
    event => event.subjectId === next.id,
    5000
  );
  const held = await test.services.queue.lease({ nodeId: 'n1' });
  await test.services.queue.complete(first.id, String(held?.leaseToken), {
    resultSummary: 'done',
  });
  const event = await released;

  assert.equal(event?.subjectId, next.id);
});
