/** @import { Job } from '../types.d.ts' */

import assert from 'node:assert/strict';
import { it } from 'node:test';

import { HOUR_MS } from '#core/constants.mjs';
import { VERSION } from '#core/version.mjs';
import { reviewSetup } from '#src/review/setup-identity.mjs';
import { fromJson } from '#store/columns.mjs';
import {
  approved,
  by,
  changes,
  finding,
  finish,
  head,
  report,
  setup,
} from '#test/review.mjs';
import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { runAgain } from '../queue/rerun.mjs';

/** @import {TestServices} from '#test/types.d.ts' */
/** @import {Site} from '../review/loop-upkeep.mjs' */
/** @import { Autopilot } from '../review/autopilot.mjs' */
/** @import { LeasedJob } from '../types.d.ts' */
/** @import { VespiaryEvent } from '#core/types.d.ts' */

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
 * @param {string} id - Root of a loop
 * @returns {Promise<Autopilot>} */
async function loopOf(t, id) {
  const { autopilot } = await t.services.jobs.get(id);
  assert.ok(autopilot);
  return autopilot;
}

/** @param {TestServices} t - Services
 * @param {(sites:Site[])=>Set<string>} [found] - What Git finds on the target
 * @returns {Promise<void>}
 */
const upkeep = (t, found = () => new Set()) =>
  t.services.reviews.endFinished(async sites => found(sites));

/** @param {Site[]} sites - Work found on the target branch
 * @returns {Set<string>} */
const allLanded = sites => new Set(sites.map(site => site.id));

/** @param {TestServices} t - Services
 * @param {Record<string,unknown>} [options] - Project review options
 * @returns {Promise<Job>}
 */
async function approvedWork(t, options) {
  const root = await setup(t, options);
  const { reviews } = t.services;
  await reviews.tick();
  await finish(t, approved);
  await reviews.tick();
  return root;
}

/** @param {TestServices} t - Services
 * @param {{id:string,projectId:string}} root - Work to review again
 * @returns {Promise<Job>}
 */
const reviewAgain = (t, root) =>
  t.services.queue.enqueue(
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

/** @param {TestServices} t - Services
 * @param {{id:string}} root - Work ready for review
 * @returns {Promise<LeasedJob>} */
async function failFix(t, root) {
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
  const { status } = await loopOf(t, root.id);
  assert.equal(status, 'fix failed');
  return fix;
}

/** A loop that waits for the owner.
 * @param {TestServices} t - Services
 * @returns {Promise<{ root: Job, approvalId: string }>} */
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
 * @param {TestServices} t - Services
 * @returns {Promise<{ root: Job, approvalId: string }>} */
async function expired(t) {
  const { reviews, approvals } = t.services;
  const loop = await asking(t);
  t.clock.advance(25 * HOUR_MS);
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
 * @param {string} text - What an earlier release said when the loop stopped
 * @returns {Promise<VespiaryEvent>} */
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
 * @param {string} target - Job the merge queue landed
 * @returns {Promise<string>}
 */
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
    const root = await setup(t);
    const fix = await failFix(t, root);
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
    const root = await setup(t);
    await failFix(t, root);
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

    t.clock.advance(HOUR_MS);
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
    t.clock.advance(HOUR_MS);
    await failFix(t, root);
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
    const { reviews } = t.services;
    const root = await approvedWork(t, { maxRounds: 1, autoFix: false });
    await reviewAgain(t, root);
    await finish(t, changes);
    await reviews.tick();
    const { status } = await loopOf(t, root.id);
    assert.equal(status, 'needs owner');
    await upkeep(t, allLanded);
    const after = await loopOf(t, root.id);
    assert.equal(after.status, 'needs owner');
  });

  it(`ends a loop that another job took over, unless that one failed too (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { queue } = t.services;
    const root = await setup(t);
    const fix = await failFix(t, root);
    t.clock.advance(HOUR_MS);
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
    await upkeep(t, allLanded);
    const withdrawn = await approvals.get(approvalId);
    assert.equal(withdrawn.state, 'cancelled');
    const ended = await loopOf(t, root.id);
    assert.equal(ended.status, 'stopped');
    const seen = await alerts(t);
    assert.deepEqual(seen.open, []);
  });

  it(`closes a landing alert once somebody landed the work by hand (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const root = await approvedWork(t);
    await upkeep(t);
    const waiting = await alerts(t);
    assert.equal(waiting.open.length, 1);
    await upkeep(t, allLanded);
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
    const loop = await asking(t);
    await endings['refusing the question'](t, loop);
    await reviewAgain(t, loop.root);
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

  for (const [how, byHand] of [
    ['the queue landed', false],
    ['somebody landed by hand', true],
  ]) {
    it(`closes the alert about the branch of work ${how} (${driver})`, async () => {
      await using t = await createTestServices({ driver });
      const { reviews } = t.services;
      const root = await approvedWork(t);
      await reviews.observe(root.projectId, 'topic', null);
      const { status } = await loopOf(t, root.id);
      assert.equal(status, 'superseded');
      await upkeep(t);
      const waiting = await alerts(t);
      assert.equal(waiting.open.length, 1);
      if (!byHand) {
        await land(t, root.id);
      }
      await upkeep(t, byHand ? allLanded : undefined);
      const seen = await alerts(t);
      assert.deepEqual(seen.open, []);
    });
  }

  it(`keeps findings made after a landing whose time nobody recorded (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const reviewedAt = t.clock.now();
    t.clock.advance(HOUR_MS);
    const { root } = await asking(t);
    t.clock.advance(HOUR_MS);
    const entry = { id: root.id, state: 'landed-equivalent', reviewedAt };
    /**
     * @param {object} times - What the first pass of an update adds
     * @returns {Promise<void>}
     */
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

it('stops unchanged work without approval even when Git inspection fails', async () => {
  await using t = await createTestServices();
  const root = await setup(t, {}, 'topic', {
    checkout: { commit: head, baseCommit: head, committed: false },
  });
  await t.store.run("UPDATE jobs SET review_status='stuck' WHERE id=?", [
    root.id,
  ]);
  await assert.rejects(
    t.services.reviews.endFinished(async () => {
      throw new Error('clone unavailable');
    }),
    /clone unavailable/
  );
  const loop = await loopOf(t, root.id);
  assert.equal(loop.status, 'stopped');
  assert.equal(loop.landed, undefined);
  assert.equal(loop.approvedSha, undefined);
  assert.match(loop.reason ?? '', /no changes/);
});

it('keeps a loop open when a failed job recorded no result', async () => {
  await using t = await createTestServices();
  const root = await setup(t, {}, 'topic', { checkout: { commit: head } });
  await t.store.run(
    "UPDATE jobs SET review_status='stuck', state='failed', metadata=? WHERE id=?",
    [JSON.stringify({}), root.id]
  );
  await upkeep(t, () => new Set());
  const loop = await loopOf(t, root.id);
  assert.notEqual(loop.status, 'stopped');
});

it('checks the original change after a no-op fix, warning about text-only findings', async () => {
  await using t = await createTestServices();
  const root = await setup(t);
  const fix = await failFix(t, root);
  await t.store.run('UPDATE jobs SET metadata=? WHERE id=?', [
    JSON.stringify({ commit: head, baseCommit: head }),
    fix.id,
  ]);
  await upkeep(t, sites => {
    assert.equal(sites[0].head, head);
    return new Set([root.id]);
  });
  const loop = await loopOf(t, root.id);
  assert.equal(loop.status, 'stopped');
  assert.equal(loop.landed, true);
  assert.equal(loop.approvedSha, undefined);
  assert.ok(
    t.eventsOf('alert').some(event => event.data.kind === 'review.findings')
  );
});

it('files outstanding findings after a squash without approving the change', async () => {
  await using t = await createTestServices();
  const { reviews, followups, queue } = t.services;
  const root = await setup(t, { convergence: 'converge' });
  await reviews.tick();
  await finish(t, report(head, [finding()]));
  await reviews.tick();
  const [fix] = await queue.list();
  await queue.cancel(fix.id, by);
  await reviews.tick();
  await upkeep(t, sites => new Set(sites.map(site => site.id)));
  const loop = await loopOf(t, root.id);
  assert.equal(loop.status, 'stopped');
  assert.equal(loop.approvedSha, undefined);
  const counts = await followups.counts({ projects: null, private: true });
  assert.equal(counts.person, 1);
});

it('dismisses only waiting loops and keeps decisions and the overview in sync', async () => {
  await using t = await createTestServices();
  const { reviews, approvals } = t.services;
  const { root, approvalId } = await asking(t);
  const before = await reviews.metrics([root.projectId]);
  assert.equal(before.items[0].needsAction, true);
  assert.equal(before.items[0].findings, 1);
  const shown = await reviews.waitingCount([root.projectId]);
  const hidden = await reviews.waitingCount([]);
  assert.equal(shown, 1);
  assert.equal(hidden, 0);
  await reviews.control(root.id, 'dismiss');
  await reviews.tick();
  await upkeep(t);
  const question = await approvals.get(approvalId);
  assert.equal(question.state, 'cancelled');
  const loop = await loopOf(t, root.id);
  assert.equal(loop.status, 'stopped');
  assert.equal(loop.approvedSha, undefined);
  assert.equal(loop.history?.length, 1);
  const after = await reviews.metrics(null);
  assert.deepEqual(after.items, []);
  assert.equal(after.approvalRate, 0);
  await assert.rejects(reviews.control(root.id, 'dismiss'), /changed/);
});

it('allows dismissal of a stuck loop but never an active review', async () => {
  await using t = await createTestServices();
  const { reviews } = t.services;
  const root = await setup(t);
  await reviews.tick();
  await assert.rejects(reviews.control(root.id, 'dismiss'), /changed/);
  await t.store.run("UPDATE jobs SET review_status='stuck' WHERE id=?", [
    root.id,
  ]);
  await reviews.control(root.id, 'dismiss');
  const loop = await loopOf(t, root.id);
  assert.equal(loop.status, 'stopped');
  assert.equal(loop.dismissed, true);
});

it('recognizes a retry of an unsuccessful replacement once it takes over', async () => {
  await using t = await createTestServices();
  const { queue } = t.services;
  const root = await setup(t);
  await failFix(t, root);
  t.clock.advance(HOUR_MS);
  const retry = await queue.rerun(root.id, by);
  await queue.cancel(retry.id, by);
  await upkeep(t);
  const still = await loopOf(t, root.id);
  assert.equal(still.status, 'fix failed');
  await queue.enqueue(
    {
      project: root.projectId,
      title: 'Finish the fix',
      prompt: 'edit',
      metadata: { retryOf: retry.id },
    },
    by
  );
  await upkeep(t);
  const ended = await loopOf(t, root.id);
  assert.equal(ended.status, 'superseded');
  assert.equal(ended.approvedSha, undefined);
  assert.ok(
    t.eventsOf('alert').some(event => event.data.kind === 'review.findings')
  );
});

/** @param {TestServices} t - Service fixture
 * @param {string} [error] - Setup failure
 * @param {Record<string,unknown>} [options] - Review policy
 * @param {{invalidFirst?:boolean,lastStarted?:(job:LeasedJob)=>Promise<void>}} [attempts] - Override the initial or final attempt
 * @returns {Promise<Job>} Original work */
async function exhaustSetup(
  t,
  error = 'setup command failed (1): store is read-only',
  options = {},
  { invalidFirst, lastStarted } = {}
) {
  const root = await setup(t, options);
  const { queue, reviews } = t.services;
  await reviews.tick();
  for (const delay of [15000, 30000, 0]) {
    if (invalidFirst && delay === 15000) {
      await finish(t, 'No verdict');
    } else {
      const job = await queue.lease({ nodeId: 'node' });
      assert.ok(job);
      if (!delay && lastStarted) {
        await lastStarted(job);
      }
      await queue.fail(job.id, job.leaseToken, { retryable: true, error });
    }
    await reviews.tick();
    if (delay) {
      t.clock.advance(delay);
      await reviews.tick();
    }
  }
  return root;
}

for (const change of [
  'setup',
  'version',
  'legacy',
  'manual',
  'landed',
  'setup then stale',
]) {
  it(`rechecks exhausted review setup once after ${change}`, async () => {
    await using t = await createTestServices();
    const root = await exhaustSetup(t);
    const { queue, reviews, projects } = t.services;
    const stuck = await loopOf(t, root.id);
    assert.ok(stuck.failureVersion);
    assert.equal(stuck.failureAt, t.clock.now());
    await upkeep(t);
    const before = await queue.list();
    assert.equal(before.length, 0);
    if (change === 'manual') {
      await reviewAgain(t, root);
      await finish(t, approved);
    }
    if (change === 'legacy' || change === 'version') {
      const row = await t.store.get('SELECT review_data FROM jobs WHERE id=?', [
        root.id,
      ]);
      const data = fromJson(row?.review_data, {});
      data.failureVersion = change === 'version' ? '0.0.1' : undefined;
      await t.store.run('UPDATE jobs SET review_data=? WHERE id=?', [
        JSON.stringify(data),
        root.id,
      ]);
    } else {
      await projects.update(root.projectId, { setupCommand: 'npm ci' });
    }
    await upkeep(t, change === 'landed' ? allLanded : undefined);
    await upkeep(t);
    const queued = await queue.list();
    if (change === 'landed' || change === 'manual') {
      assert.equal(queued.length, 0);
      return;
    }
    assert.equal(queued.length, 1);
    assert.equal(queued[0].metadata.reviewCommit, head);
    const job = await queue.lease({ nodeId: 'node' });
    assert.ok(job);
    await queue.fail(job.id, job.leaseToken, {
      retryable: false,
      error: 'setup command failed (1): still read-only',
    });
    await reviews.tick();
    await projects.update(root.projectId, {
      setupCommand: 'npm ci --ignore-scripts',
    });
    if (change === 'setup then stale') {
      await reviews.endFinished(async (_, stale) => {
        stale.add(root.id);
        return new Set();
      });
      const stale = await loopOf(t, root.id);
      assert.equal(stale.status, 'blocked');
      assert.match(stale.reason ?? '', /stale.*Submit a rebased change/);
      const remaining = await queue.list();
      assert.equal(remaining.length, 0);
      return;
    }
    await upkeep(t);
    const after = await loopOf(t, root.id);
    assert.equal(after.status, 'stuck');
    assert.match(after.reason ?? '', /one recovery attempt/);
    const remaining = await alerts(t);
    assert.equal(remaining.open.length, 1);
  });
}

const lockFailure =
  'setup command failed (1): No entry for pkg@1 in the lockfile';

for (const scenario of [
  'setupCommand changes',
  'reviewInstall changes',
  'setupCommand changes and lockfile repair fails',
  'setupCommand changes and lockfile repair fails before a review finds blockers',
  'setupCommand changes and a manual review is queued',
  'setupCommand changes then returns to the failed setup',
  'setupCommand stays the same',
]) {
  it(`rechecks the failed attempt's setup after ${scenario}`, async () => {
    await using t = await createTestServices();
    const { projects, queue, reviews } = t.services;
    const repair = scenario.includes('lockfile repair');
    let fingerprint;
    const root = await exhaustSetup(
      t,
      repair ? lockFailure : undefined,
      { autoFix: repair },
      {
        lastStarted: async job => {
          const project = await projects.get(job.projectId);
          fingerprint = reviewSetup(project);
          await queue.markRunning(job.id, job.leaseToken, {
            reviewSetup: fingerprint,
          });
          if (scenario.startsWith('reviewInstall')) {
            await projects.update(project.id, { reviewInstall: true });
          } else if (scenario.includes('changes')) {
            await projects.update(project.id, { setupCommand: 'npm ci' });
            if (scenario.includes('returns')) {
              await projects.update(project.id, {
                setupCommand: project.setupCommand,
              });
            }
          }
          // The post-launch PID update must keep the original fingerprint.
          await queue.markRunning(job.id, job.leaseToken, { pid: 123 });
        },
      }
    );
    if (repair) {
      const writer = await queue.lease({ nodeId: 'node' });
      assert.equal(writer?.metadata.repairLockfile, true);
      assert.ok(writer);
      await queue.fail(writer.id, writer.leaseToken, {
        retryable: false,
        error: 'writer failed',
      });
      await reviews.tick();
    }
    const stuck = await loopOf(t, root.id);
    assert.equal(stuck.failureSetup, fingerprint);
    let manual;
    if (scenario.includes('manual review')) {
      manual = await reviewAgain(t, root);
    }
    await upkeep(t);
    await upkeep(t);
    const queued = await queue.list();
    if (scenario.endsWith('stays the same') || scenario.includes('returns')) {
      assert.deepEqual(queued, []);
      return;
    }
    assert.equal(queued.length, 1);
    assert.equal(queued[0].kind, 'review');
    assert.equal(queued[0].metadata.reviewCommit, head);
    if (manual) {
      assert.equal(queued[0].id, manual.id);
    }
    if (scenario.endsWith('finds blockers')) {
      await finish(t, changes);
      await reviews.tick();
      const [writer] = await queue.list();
      assert.equal(writer?.mode, 'rw');
      assert.equal(writer.metadata.repairLockfile, undefined);
    }
  });
}

for (const scenario of [
  'missing lock entry with autoFix false',
  'invalid report followed by setup failures',
]) {
  it(`retries after setup changes for ${scenario}`, async () => {
    await using t = await createTestServices();
    const missing = scenario.startsWith('missing');
    const root = await exhaustSetup(
      t,
      missing ? lockFailure : undefined,
      { autoFix: !missing },
      { invalidFirst: !missing }
    );
    const { projects, queue } = t.services;
    const stuck = await loopOf(t, root.id);
    assert.equal(stuck.status, 'stuck');
    if (scenario.startsWith('invalid')) {
      assert.equal(stuck.contractFailures, 1);
    }
    await projects.update(root.projectId, { setupCommand: 'npm ci' });
    await upkeep(t);
    const [review] = await queue.list();
    assert.equal(review.kind, 'review');
    assert.equal(review.metadata.reviewCommit, head);
  });
}

for (const outcome of [
  'new commit succeeds',
  'first reviewer fails on new commit',
  'first reviewer fails on the same commit',
  'repair fails then manual review succeeds',
]) {
  it(`tracks the correct review and retry budget when ${outcome}`, async () => {
    await using t = await createTestServices();
    const root = await exhaustSetup(t, lockFailure);
    const { queue, reviews } = t.services;
    const [fix] = await queue.list();
    const outcomeState = await loopOf(t, root.id);
    assert.ok(fix, outcomeState.reason);
    assert.equal(fix.parentId, root.id);
    assert.equal(fix.mode, 'rw');
    assert.match(fix.prompt, /pkg@1/);
    if (outcome.startsWith('repair fails')) {
      const writer = await queue.lease({ nodeId: 'node' });
      assert.ok(writer);
      await queue.fail(writer.id, writer.leaseToken, {
        retryable: false,
        error: 'writer failed',
      });
      await reviews.tick();
      const stuck = await loopOf(t, root.id);
      assert.equal(stuck.workId, root.id);
      assert.equal(stuck.history?.at(-1)?.head, head);
      assert.equal(stuck.reviewId, stuck.history?.at(-1)?.reviewId);
      const before = await alerts(t);
      assert.equal(before.open.length, 1);
      t.clock.advance(1);
      await reviewAgain(t, root);
      await finish(t, approved);
      await upkeep(t);
      const remaining = await alerts(t);
      assert.deepEqual(remaining.open, []);
      assert.ok(
        remaining.reasons.includes('A later review approved this commit.')
      );
      return;
    }
    const same = outcome.includes('same commit');
    const repaired = same ? head : 'b'.repeat(40);
    await finish(t, 'updated lockfile', { commit: repaired, committed: !same });
    await reviews.tick();
    const [review] = await queue.list();
    assert.equal(review.metadata.reviewCommit, repaired);
    if (outcome.startsWith('first')) {
      const attempt = await queue.lease({ nodeId: 'node' });
      assert.ok(attempt);
      await queue.fail(attempt.id, attempt.leaseToken, {
        retryable: false,
        error: 'setup command failed (1): transient',
      });
      await reviews.tick();
      const loop = await loopOf(t, root.id);
      assert.equal(loop.status, same ? 'stuck' : 'reviewing');
      assert.equal(loop.failures, same ? 4 : 1);
      if (same) {
        return;
      }
      t.clock.advance(15000);
      await reviews.tick();
      const [retry] = await queue.list();
      assert.equal(retry.metadata.reviewCommit, repaired);
    }
  });
}

for (const scenario of [
  'same commit after a successful merge queue rebuild',
  'moving branch after a successful merge queue rebuild',
  'failed merge queue rebuild after deleting the original',
  'failed review lockfile writer after deleting the original',
]) {
  it(`preserves recovery inputs when running again from ${scenario}`, async () => {
    await using t = await createTestServices();
    const rebuild = scenario.includes('merge queue rebuild');
    const sameCommit = scenario.startsWith('same commit');
    const succeeded = scenario.includes('successful');
    const root = await (rebuild
      ? setup(t, { enabled: false })
      : exhaustSetup(t, lockFailure));
    const { jobs, queue, reviews } = t.services;
    const base = '1'.repeat(40);
    const checkout = '2'.repeat(40);
    if (rebuild) {
      await queue.enqueue(
        {
          project: root.projectId,
          parentId: root.id,
          title: 'Rebuild',
          prompt: 'Reapply the reviewed change',
          baseRef: 'main',
          maxAttempts: 1,
          metadata: {
            rebuild: true,
            rebuildHead: head,
            rebuildBase: base,
            mergeFix: root.id,
          },
        },
        { by: 'merge-queue' }
      );
    }
    const job = await queue.lease({ nodeId: 'node' });
    assert.ok(job);
    if (succeeded) {
      await queue.complete(job.id, job.leaseToken, {
        metadata: { baseCommit: checkout },
      });
    } else {
      await queue.fail(job.id, job.leaseToken, {
        retryable: false,
        error: 'recovery failed',
      });
    }
    await reviews.tick();
    /** @param {string} id - Finished attempt
     * @returns {ReturnType<typeof runAgain>} New recovery job */
    const repeat = id =>
      runAgain(t.services, id, { actor: by, sameCommit }, async input => {
        const queued = await queue.enqueue(input, by);
        return { job: queued, approvalRef: null };
      });
    let copy = await repeat(job.id);
    if (!succeeded) {
      const attempt = await queue.lease({ nodeId: 'node' });
      assert.equal(attempt?.id, copy.job.id);
      assert.ok(attempt);
      await queue.fail(attempt.id, attempt.leaseToken, {
        retryable: false,
        error: 'copy failed',
      });
      const saved = await t.store.get(
        'SELECT recovery_origin FROM jobs WHERE id=?',
        [copy.job.id]
      );
      assert.equal(
        saved?.recovery_origin,
        rebuild ? 'merge-queue' : 'review-autopilot'
      );
      const removed = await jobs.remove({ ids: [job.id] }, by);
      assert.equal(removed.deleted, 1);
      copy = await repeat(copy.job.id);
    }
    assert.equal(copy.mode, 'new');
    assert.equal(copy.job.parentId, root.id);
    assert.equal(copy.job.baseRef, sameCommit ? checkout : job.baseRef);
    assert.equal(copy.job.branch, null);
    if (rebuild) {
      assert.equal(copy.job.metadata.rebuild, true);
      assert.equal(copy.job.metadata.rebuildBase, base);
      assert.equal(copy.job.metadata.rebuildHead, head);
      assert.equal(copy.job.metadata.fixCommit, undefined);
    } else {
      assert.equal(copy.job.metadata.repairLockfile, true);
      assert.equal(copy.job.metadata.fixCommit, head);
    }
  });
}

it('reports a confirmed stale branch once without dismissing it', async () => {
  await using t = await createTestServices();
  const root = await exhaustSetup(t);
  await t.services.reviews.endFinished(async (_, stale) => {
    stale.add(root.id);
    return new Set();
  });
  await upkeep(t);
  const loop = await loopOf(t, root.id);
  assert.equal(loop.status, 'blocked');
  const remaining = await alerts(t);
  assert.equal(remaining.open.length, 1);
  assert.match(remaining.open[0], /stale.*Submit a rebased change/);
});

/** @param {TestServices} t - Services
 * @returns {Promise<Job>} A loop whose reviewer could not run three times */
async function stuckReview(t) {
  const work = await setup(t);
  const { reviews, queue } = t.services;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await reviews.tick();
    t.clock.advance(60_000);
    await reviews.tick();
    const job = await queue.lease({ nodeId: 'node' });
    assert.ok(job);
    await queue.fail(job.id, job.leaseToken, {
      error: 'no package store',
      retryable: false,
    });
  }
  await reviews.tick();
  const loop = await loopOf(t, work.id);
  assert.equal(loop.status, 'stuck');
  return work;
}

for (const change of ['setup', 'version']) {
  it(`reviews a stuck loop once more after a ${change} change`, async () => {
    await using t = await createTestServices();
    const work = await stuckReview(t);
    const { reviews, queue, projects } = t.services;
    await upkeep(t);
    const unchanged = await queue.list();
    assert.deepEqual(unchanged, []);
    if (change === 'setup') {
      await projects.update(work.projectId, { setupCommand: 'npm ci' });
    } else {
      await t.store.run(
        'UPDATE jobs SET review_data = REPLACE(review_data, ?, ?) WHERE id = ?',
        [`"failureVersion":"${VERSION}"`, '"failureVersion":"0.0.1"', work.id]
      );
    }
    await upkeep(t);
    const [review, ...others] = await queue.list();
    assert.deepEqual(others, []);
    assert.equal(review.metadata.reviewCommit, head);
    const retrying = await loopOf(t, work.id);
    assert.equal(retrying.status, 'reviewing');
    const open = await alerts(t);
    assert.deepEqual(open.open, []);

    await fail(t);
    await reviews.tick();
    const again = await loopOf(t, work.id);
    assert.equal(again.status, 'stuck');
    await projects.update(work.projectId, { setupCommand: 'npm install' });
    await upkeep(t);
    const later = await queue.list();
    assert.deepEqual(later, []);
    const seen = await alerts(t);
    assert.equal(seen.open.length, 1);
  });
}

it('leaves a review a person holds alone after a setup change', async () => {
  await using t = await createTestServices();
  const work = await stuckReview(t);
  const { queue, projects } = t.services;
  const { reviewId } = await loopOf(t, work.id);
  assert.ok(reviewId);
  await queue.retry(reviewId, { by: 'cli' });
  await queue.park(reviewId, { by: 'cli' });
  await projects.update(work.projectId, { setupCommand: 'npm ci' });
  await upkeep(t);
  const jobs = await queue.list({ state: 'parked' });
  assert.deepEqual(
    jobs.map(job => [job.id, job.metadata.parkReason]),
    [[reviewId, 'held']]
  );
  const loop = await loopOf(t, work.id);
  assert.equal(loop.status, 'stuck');
});

it('gives a failure recorded before versions one more review', async () => {
  await using t = await createTestServices();
  const work = await stuckReview(t);
  await t.store.run(
    'UPDATE jobs SET review_data = REPLACE(review_data, ?, ?) WHERE id = ?',
    ['"failureVersion"', '"unknown"', work.id]
  );
  await upkeep(t);
  const queued = await t.services.queue.list();
  assert.equal(queued.length, 1);
});

it('retires a stuck loop whose work landed instead of reviewing it', async () => {
  await using t = await createTestServices();
  const work = await stuckReview(t);
  await t.services.projects.update(work.projectId, { setupCommand: 'npm ci' });
  await upkeep(t, allLanded);
  const queued = await t.services.queue.list();
  assert.deepEqual(queued, []);
});

/** @param {TestServices} t - Services
 * @returns {Promise<void>} Fails the one queued job */
async function fail(t) {
  const job = await t.services.queue.lease({ nodeId: 'node' });
  assert.ok(job);
  await t.services.queue.fail(job.id, job.leaseToken, {
    error: 'no package store',
    retryable: false,
  });
}

it('retires a stuck card only for a live queue entry for the current fix and head', async () => {
  await using t = await createTestServices();
  const root = await setup(t);
  const { reviews, kv } = t.services;
  await reviews.tick();
  await finish(t, changes);
  await reviews.tick();
  const commit = 'c'.repeat(40);
  const fix = await finish(t, 'B1 fixed: tests/save.test.mjs', { commit });
  await t.store.run(
    "UPDATE jobs SET review_status='stuck',review_cutoff_at=? WHERE id=?",
    [t.clock.now(), root.id]
  );
  const entry = {
    id: fix.id,
    head: commit,
    state: 'queued',
    reviewedAt: t.clock.now(),
  };
  for (const patch of [
    { id: root.id },
    { head },
    { state: 'removed' },
    { reviewedAt: entry.reviewedAt - 1 },
    {},
  ]) {
    await kv.set('merge.queue', 'lane', {
      project: root.projectId,
      entries: [{ ...entry, ...patch }],
    });
    await upkeep(t);
    const count = await reviews.waitingCount(null);
    assert.equal(count, Number(Object.keys(patch).length > 0));
  }
  const done = await loopOf(t, root.id);
  assert.equal(done.status, 'stopped');
  assert.match(done.reason ?? '', /merge queue/);
  assert.equal(done.approvedSha, undefined);
});
