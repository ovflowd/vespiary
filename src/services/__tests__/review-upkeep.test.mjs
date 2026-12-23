import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { fromJson } from '../utils.mjs';
import {
  approved,
  by,
  changes,
  finding,
  finish,
  head,
  report,
  setup,
} from './review-fixtures.mjs';

/** @import {TestServices} from '#test/types.d.ts' */
/** @import {Site} from '../review/loop-upkeep.mjs' */

const HOUR = 3600000;

/** @param {TestServices} t - Services
 * @returns {Promise<{open:string[],reasons:string[]}>} Texts of the open review alerts, and why the others closed */
async function alerts(t) {
  await t.services.eventsLog.sweepAlerts();
  const rows = await t.store.all(
    "SELECT data, alert_reason FROM events WHERE type='alert' ORDER BY id"
  );
  const own = rows
    .map(row => ({ ...fromJson(row.data, {}), reason: row.alert_reason }))
    .filter(row => row.kind === 'review.autopilot');
  return {
    open: own.filter(row => !row.reason).map(row => row.text),
    reasons: own.flatMap(row => row.reason ?? []),
  };
}

/** @param {TestServices} t - Services
 * @param {string} id - Root of a loop */
async function loopOf(t, id) {
  const { autopilot } = await t.services.jobs.get(id);
  assert.ok(autopilot);
  return autopilot;
}

/** @param {TestServices} t - Services
 * @param {(sites:Site[])=>Set<string>} [found] - What Git finds on the target */
const upkeep = (t, found = () => new Set()) =>
  t.services.reviews.endFinished(async sites => found(sites));

/** A loop whose fix failed, with its alert.
 * @param {TestServices} t - Services */
async function failedFix(t) {
  const { reviews, queue } = t.services;
  const root = await setup(t);
  await reviews.tick();
  await finish(t, changes);
  await reviews.tick();
  const fix = await queue.lease({ nodeId: 'node' });
  assert.ok(fix);
  await queue.fail(fix.id, fix.leaseToken, {
    error: 'runner failed',
    retryable: false,
  });
  await reviews.tick();
  const { status } = await loopOf(t, root.id);
  assert.equal(status, 'fix failed');
  return { root, fix };
}

/** A loop that waits for the owner.
 * @param {TestServices} t - Services */
async function asking(t) {
  const { reviews } = t.services;
  const root = await setup(t, { maxRounds: 1, autoFix: false });
  await reviews.tick();
  await finish(t, changes);
  await reviews.tick();
  const { status, approvalId } = await loopOf(t, root.id);
  assert.equal(status, 'needs owner');
  assert.ok(approvalId);
  return { root, approvalId };
}

/** Ways to end a loop, each with whether somebody meant to.
 * @type {Record<string,(t:TestServices,loop:{root:{id:string},approvalId:string})=>Promise<unknown>>} */
const endings = {
  'refusing the question': ({ services }, { approvalId }) =>
    services.approvals.decide(approvalId, {
      by: 'owner',
      via: 'web',
      roles: ['owner'],
      approve: false,
    }),
  'withdrawing the question': ({ services }, { approvalId }) =>
    services.approvals.cancel(approvalId, { by: 'owner' }),
  'stopping the reviews': ({ store, clock }, { root }) =>
    store.run(
      'INSERT INTO review_extensions (job_id, rounds, cancelled_at) VALUES (?, 0, ?)',
      [root.id, clock.now()]
    ),
};

/** Let the question of a loop expire, which ends the loop with an alert.
 * @param {TestServices} t - Services */
async function expired(t) {
  const { reviews, approvals } = t.services;
  const loop = await asking(t);
  t.clock.advance(25 * HOUR);
  await approvals.expireDue();
  await reviews.tick();
  const { status } = await loopOf(t, loop.root.id);
  assert.equal(status, 'stopped');
  const seen = await alerts(t);
  assert.equal(seen.open.length, 1);
  return loop;
}

/** @param {TestServices} t - Services
 * @param {string} id - Loop
 * @param {string} text - What an earlier release said when the loop stopped */
const formerAlert = (t, id, text) =>
  t.services.eventsLog.append('alert', {
    subject: { kind: 'job', id },
    data: {
      level: 'warn',
      kind: 'review.autopilot',
      jobId: id,
      status: 'stopped',
      text,
      cta: 'Review',
    },
  });

/** @param {TestServices} t - Services
 * @param {string} target - Job the merge queue landed */
const land = (t, target) =>
  t.services.audit.record({
    actor: 'merge-queue',
    via: 'merge-queue',
    action: 'merge.landed',
    target,
    data: {},
  });

for (const driver of DRIVERS) {
  it(`raises no alert for a cancelled review and lets it resume (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { reviews, queue } = t.services;
    const root = await setup(t);
    await reviews.tick();
    const [review] = await queue.list();
    await queue.cancel(review.id, by);
    await reviews.tick();
    const cancelled = await loopOf(t, root.id);
    assert.equal(cancelled.status, 'review cancelled');
    const seen = await alerts(t);
    assert.deepEqual(seen, { open: [], reasons: [] });
    const { items, stuck } = await reviews.metrics(null);
    assert.deepEqual({ items, stuck }, { items: [], stuck: 0 });
    await queue.resume(review.id, by);
    const resumed = await loopOf(t, root.id);
    assert.equal(resumed.status, 'reviewing');
    await finish(t, approved);
    await reviews.tick();
    const done = await loopOf(t, root.id);
    assert.equal(done.status, 'approved');
  });

  it(`raises no alert for a cancelled fix and lets it resume (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { reviews, queue } = t.services;
    const root = await setup(t, { convergence: 'converge' });
    await reviews.tick();
    await finish(t, report(head, [finding()]));
    await reviews.tick();
    const [fix] = await queue.list();
    assert.equal(fix.mode, 'rw');
    await queue.cancel(fix.id, by);
    await reviews.tick();
    const cancelled = await loopOf(t, root.id);
    assert.equal(cancelled.status, 'review cancelled');
    const seen = await alerts(t);
    assert.deepEqual(seen.open, []);
    await queue.resume(fix.id, by);
    const resumed = await loopOf(t, root.id);
    assert.equal(resumed.status, 'fixing');
  });

  it(`closes what earlier releases left open for cancelled work (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { reviews, queue, eventsLog } = t.services;
    const { root, fix } = await failedFix(t);
    await t.store.run("UPDATE jobs SET state='cancelled' WHERE id=?", [fix.id]);
    const other = await queue.enqueue(
      { project: root.projectId, title: 'other', prompt: 'x' },
      by
    );
    await t.store.run(
      "UPDATE jobs SET state='succeeded', review_status='review cancelled', review_data=? WHERE id=?",
      [JSON.stringify({ workId: other.id, history: [] }), other.id]
    );
    await eventsLog.append('alert', {
      subject: { kind: 'job', id: other.id },
      data: {
        level: 'warn',
        kind: 'review.autopilot',
        jobId: other.id,
        status: 'review cancelled',
        text: 'Review cancelled. Resume it to continue.',
        cta: 'Review',
      },
    });
    await upkeep(t);
    const { status } = await loopOf(t, root.id);
    assert.equal(status, 'review cancelled');
    const seen = await alerts(t);
    assert.deepEqual(seen.open, []);
    assert.deepEqual(seen.reasons, ['Review moved on', 'Cancelled on purpose']);
    const metrics = await reviews.metrics(null);
    assert.deepEqual(metrics.items, []);
  });

  it(`ends a waiting loop and its alert once its work landed (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { reviews } = t.services;
    const { root } = await failedFix(t);
    await upkeep(t, sites => {
      assert.deepEqual(sites, [
        { id: root.id, projectId: root.projectId, branches: ['topic'], head },
      ]);
      return new Set();
    });
    const waiting = await alerts(t);
    assert.equal(waiting.open.length, 1);
    const before = await reviews.metrics(null);
    assert.equal(before.stuck, 1);

    t.clock.advance(HOUR);
    await land(t, root.id);
    await upkeep(t);
    const { status, reason } = await loopOf(t, root.id);
    assert.equal(status, 'stopped');
    assert.equal(reason, 'The work is on its target branch.');
    const seen = await alerts(t);
    assert.deepEqual(seen.open, []);
    const after = await reviews.metrics(null);
    assert.equal(after.stuck, 0);
  });

  it(`keeps the findings of a review that came after the landing (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const root = await setup(t);
    await land(t, root.id);
    t.clock.advance(HOUR);
    const { reviews, queue } = t.services;
    await reviews.tick();
    await finish(t, changes);
    await reviews.tick();
    const fix = await queue.lease({ nodeId: 'node' });
    assert.ok(fix);
    await queue.fail(fix.id, fix.leaseToken, {
      error: 'runner failed',
      retryable: false,
    });
    await reviews.tick();
    await upkeep(t, sites => {
      assert.deepEqual(sites, []);
      return new Set();
    });
    const { status } = await loopOf(t, root.id);
    assert.equal(status, 'fix failed');
    const seen = await alerts(t);
    assert.equal(seen.open.length, 1);
  });

  it(`keeps the findings of another review of approved work (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { reviews, queue, jobs } = t.services;
    const root = await setup(t, { maxRounds: 1, autoFix: false });
    await reviews.tick();
    await finish(t, approved);
    await reviews.tick();
    await queue.enqueue(
      {
        project: root.projectId,
        kind: 'review',
        title: 'look again',
        prompt: 'review',
        parentId: root.id,
        mode: 'ro',
      },
      by
    );
    await finish(t, changes);
    await reviews.tick();
    const { status } = await loopOf(t, root.id);
    assert.equal(status, 'needs owner');
    await upkeep(t, sites => new Set(sites.map(site => site.id)));
    const { autopilot } = await jobs.get(root.id);
    assert.equal(autopilot?.status, 'needs owner');
  });

  it(`ends a loop that another job took over, unless that one failed too (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { queue } = t.services;
    const { root, fix } = await failedFix(t);
    t.clock.advance(HOUR);
    const first = await queue.rerun(fix.id, by);
    await queue.cancel(first.id, by);
    await upkeep(t);
    const still = await loopOf(t, root.id);
    assert.equal(still.status, 'fix failed');
    await queue.rerun(root.id, by);
    await upkeep(t);
    const { status } = await loopOf(t, root.id);
    assert.equal(status, 'superseded');
    const seen = await alerts(t);
    assert.deepEqual(seen.open, []);
  });

  it(`withdraws the question about work somebody landed by hand (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { approvals } = t.services;
    const { root, approvalId } = await asking(t);
    await upkeep(t);
    const open = await approvals.get(approvalId);
    assert.equal(open.state, 'pending');
    await upkeep(t, sites => new Set(sites.map(site => site.id)));
    const withdrawn = await approvals.get(approvalId);
    assert.equal(withdrawn.state, 'cancelled');
    const ended = await loopOf(t, root.id);
    assert.equal(ended.status, 'stopped');
    const seen = await alerts(t);
    assert.deepEqual(seen.open, []);
  });

  it(`closes a landing alert once somebody landed the work by hand (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { reviews } = t.services;
    const root = await setup(t);
    await reviews.tick();
    await finish(t, approved);
    await reviews.tick();
    await upkeep(t);
    const waiting = await alerts(t);
    assert.equal(waiting.open.length, 1);
    await upkeep(t, sites => new Set(sites.map(site => site.id)));
    const seen = await alerts(t);
    assert.deepEqual(seen.open, []);
    const { status } = await loopOf(t, root.id);
    assert.equal(status, 'approved');
  });

  for (const [name, stop] of Object.entries(endings)) {
    it(`raises no alert for ${name}, and closes an earlier one (${driver})`, async () => {
      await using t = await createTestServices({ driver });
      const loop = await asking(t);
      await stop(t, loop);
      await t.services.reviews.tick();
      const { status, reason } = await loopOf(t, loop.root.id);
      assert.equal(status, 'stopped');
      assert.ok(reason);
      const seen = await alerts(t);
      assert.deepEqual(seen, { open: [], reasons: ['Review moved on'] });

      await formerAlert(t, loop.root.id, 'Owner decision cancelled.');
      await upkeep(t);
      const after = await alerts(t);
      assert.deepEqual(after, {
        open: [],
        reasons: ['Review moved on', 'Cancelled on purpose'],
      });
    });
  }

  it(`raises no alert if another review finds the question refused (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { queue } = t.services;
    const loop = await asking(t);
    await endings['refusing the question'](t, loop);
    await queue.enqueue(
      {
        project: loop.root.projectId,
        kind: 'review',
        title: 'look again',
        prompt: 'review',
        parentId: loop.root.id,
        mode: 'ro',
      },
      by
    );
    const { status } = await loopOf(t, loop.root.id);
    assert.equal(status, 'stopped');
    const seen = await alerts(t);
    assert.deepEqual(seen.open, []);
  });

  it(`keeps the alert about an expired question until the work landed (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { root } = await expired(t);
    await upkeep(t);
    const waiting = await alerts(t);
    assert.deepEqual(waiting.open, ['The question to the owner expired.']);
    await land(t, root.id);
    await upkeep(t);
    const seen = await alerts(t);
    assert.deepEqual(seen.open, []);
    const { status } = await loopOf(t, root.id);
    assert.equal(status, 'stopped');
  });

  it(`closes the alert about an expired question once another job took over (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { root } = await expired(t);
    await t.services.queue.rerun(root.id, by);
    await upkeep(t);
    const seen = await alerts(t);
    assert.deepEqual(seen.open, []);
  });

  for (const how of ['the queue landed', 'somebody landed by hand']) {
    it(`closes the alert about the branch of work ${how} (${driver})`, async () => {
      await using t = await createTestServices({ driver });
      const { reviews } = t.services;
      const root = await setup(t);
      await reviews.tick();
      await finish(t, approved);
      await reviews.tick();
      await reviews.observe(root.projectId, 'topic', null);
      const { status } = await loopOf(t, root.id);
      assert.equal(status, 'superseded');
      await upkeep(t);
      const waiting = await alerts(t);
      assert.equal(waiting.open.length, 1);
      const byHand = how.includes('hand');
      if (!byHand) {
        await land(t, root.id);
      }
      await upkeep(
        t,
        sites => new Set(byHand ? sites.map(site => site.id) : [])
      );
      const seen = await alerts(t);
      assert.deepEqual(seen.open, []);
    });
  }

  it(`keeps findings made after a landing whose time nobody recorded (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const reviewedAt = t.clock.now();
    t.clock.advance(HOUR);
    const { root } = await asking(t);
    t.clock.advance(HOUR);
    const entry = { id: root.id, state: 'landed-equivalent', reviewedAt };
    /** @param {object} times - What the first pass of an update adds */
    const store = times =>
      t.services.kv.set('merge.queue', 'lane', {
        project: root.projectId,
        entries: [{ ...entry, ...times }],
      });
    await store({ leftAt: t.clock.now() });
    await upkeep(t);
    const open = await loopOf(t, root.id);
    assert.equal(open.status, 'needs owner');
    await store({ finishedAt: t.clock.now() });
    await upkeep(t);
    const { status } = await loopOf(t, root.id);
    assert.equal(status, 'stopped');
  });
}
