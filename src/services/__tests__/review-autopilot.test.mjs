import assert from 'node:assert/strict';
import { it } from 'node:test';

import { satelliteReadiness } from '#cluster/lease-terms.mjs';
import { createLogger } from '#core/logger.mjs';
import { createSecrets } from '#core/secrets.mjs';
import { refreshPulls } from '#git/delivery.mjs';
import { hostDeps } from '#git/host-deps.mjs';
import { createFakeHost } from '#test/fake-git-host.mjs';
import {
  awaitRetry,
  setup,
  finish,
  by,
  head,
  next,
  approved,
  defect,
  note,
  changes,
} from '#test/review.mjs';
import { createTestServices, TEST_KEY } from '#test/services.mjs';
import { reviewedAccount, unavailableExcept } from '#test/terms.mjs';

import { createServices } from '../index.mjs';
import { accountReasons } from '../queue/availability.mjs';

/** @import { Job, NodeInfo, Services } from '../types.d.ts' */
/** @import {TestServices} from '#test/types.d.ts' */
/** Reopens services against the same store to exercise persisted review state.
 * @param {Awaited<ReturnType<typeof createTestServices>>} t - Test services
 * @returns {Services}
 */
const restartServices = t =>
  createServices({
    ...t,
    secrets: createSecrets(TEST_KEY),
    log: createLogger({ level: 'silent' }),
  });

it('continues the exact branch through a restart, fixes only blockers and approves the new SHA', async () => {
  await using t = await createTestServices();
  const work = await setup(t, {
    reviewer: { provider: 'codex', model: 'gpt-5', effort: 'low' },
    fix: { provider: 'claude' },
    checks: 'npm test',
  });
  const { reviews, queue, jobs, kv } = t.services;
  await reviews.tick();
  const [review] = await queue.list();
  assert.equal(review.parentId, work.id);
  assert.equal(review.mode, 'ro');
  assert.equal(review.baseRef, head);
  assert.equal(review.effort, 'low');
  assert.match(review.prompt, /Code review of our own project/);
  const completed = await finish(t, changes);
  assert.deepEqual(completed.metadata.blockers, [defect]);
  const restarted = restartServices(t);
  await restarted.reviews.tick();
  await reviews.tick();
  const pending = await queue.list();
  assert.equal(pending.length, 1);
  const [fix] = pending;
  assert.equal(fix.metadata.fixCommit, head);
  assert.equal(fix.metadata.fixBranch, 'topic');
  assert.equal(fix.mode, 'rw');
  assert.equal(fix.provider, 'claude');
  assert.ok(fix.priority > 0);
  assert.ok(fix.prompt.includes(defect));
  assert.ok(fix.prompt.includes(changes));
  assert.equal(fix.branch, work.branch);
  assert.match(fix.prompt, /npm test/);
  await finish(t, 'B1 fixed: opens job safely', { commit: next });
  await reviews.tick();
  const [verify] = await queue.list();
  assert.equal(verify.metadata.reviewCommit, next);
  assert.equal(verify.parentId, fix.id);
  await finish(t, `VERDICT: APPROVED ${next}`, { baseCommit: next });
  await reviews.tick();
  const done = await jobs.get(work.id);
  assert.equal(done.autopilot?.approvedSha, next);
  assert.deepEqual(done.autopilot?.history?.[0].minors, [note]);
  const entries = await kv.keys('merge.reviews');
  assert.equal(entries.length, 1);
});

it('attaches an existing review and refuses a concurrent duplicate', async () => {
  await using t = await createTestServices();
  const work = await setup(t, { autoQueue: false });
  const { queue, reviews, jobs, kv } = t.services;
  const input = {
    project: work.projectId,
    kind: /** @type {const} */ ('review'),
    title: 'manual',
    prompt: 'inspect',
    parentId: work.id,
  };
  const manual = await queue.enqueue(input, by);
  await reviews.tick();
  await assert.rejects(queue.enqueue(input, by), /already covers/);
  const done = await finish(t, approved);
  assert.equal(done.id, manual.id);
  await reviews.tick();
  const root = await jobs.get(work.id);
  assert.equal(root.autopilot?.approvedSha, head);
  const entries = await kv.keys('merge.reviews');
  assert.deepEqual(entries, []);
});

for (const failure of ['refusal', 'runner']) {
  it(`backs off twice and alerts once for ${failure}`, async () => {
    await using t = await createTestServices();
    const work = await setup(t);
    const { reviews, jobs, queue, eventsLog } = t.services;
    await reviews.tick();
    for (const delay of [15000, 30000, 0]) {
      if (failure === 'refusal') {
        const job = await finish(t, 'I cannot review this.');
        assert.equal(job.metadata.reviewCommit, head);
        assert.equal(job.metadata.verdict, 'review failed');
      } else {
        await fail(t);
      }
      await reviews.tick();
      if (delay) {
        await awaitRetry(t, delay);
      }
    }
    await reviews.tick();
    const done = await jobs.get(work.id);
    assert.equal(done.autopilot?.status, 'stuck');
    assert.equal(done.autopilot?.round, 0);
    assert.equal(done.autopilot?.history?.length, 3);
    if (failure === 'refusal') {
      assert.match(
        done.autopilot.history[0].reviewFailure ?? '',
        /final VERDICT line/
      );
    }
    const pending = await queue.list();
    assert.deepEqual(pending, []);
    assert.equal(
      t
        .eventsOf('alert')
        .filter(event => /two retries/.test(String(event.data.text))).length,
      1
    );

    await eventsLog.sweepAlerts();
    const [alert] = await eventsLog.recent({ alerts: 'open' });
    assert.equal(alert.data.status, 'stuck');

    t.clock.advance(1);
    await manualReview(t, work);
    await finish(t, approved, { baseCommit: next });
    await eventsLog.sweepAlerts();
    const open = await eventsLog.recent({ alerts: 'open' });
    assert.ok(open.some(event => event.id === alert.id));

    await manualReview(t, work);
    const valid = await finish(t, approved);
    assert.equal(valid.metadata.reviewedSha, head);
    await eventsLog.sweepAlerts();
    const history = await eventsLog.recent({ alerts: 'history' });
    assert.equal(
      history.find(event => event.id === alert.id)?.data.resolution,
      'Reviewed successfully'
    );
  });
}

it('requires a reserved owner decision at the cap', async () => {
  await using t = await createTestServices();
  const work = await setup(t, { maxRounds: 1 });
  const { reviews, approvals, jobs, queue } = t.services;
  await reviews.tick();
  await finish(t, changes);
  await reviews.tick();
  await reviews.tick();
  const root = await jobs.get(work.id);
  assert.equal(root.autopilot?.status, 'needs owner');
  const pending = await approvals.list({ jobId: work.id });
  assert.equal(pending.length, 1);
  await assert.rejects(
    approvals.create({
      kind: 'approval',
      requestedBy: 'agent',
      summary: 'extend',
    }),
    /reserved/
  );
  const decision = { by: 'human', via: 'web', approve: true };
  await assert.rejects(
    approvals.decide(pending[0].id, { ...decision, roles: ['approver'] }),
    /owners/
  );
  await approvals.decide(pending[0].id, { ...decision, roles: ['owner'] });
  await reviews.tick();
  const [fix] = await queue.list();
  assert.equal(fix.metadata.fixOf, work.id);
});

it('respects disabled projects, pauses, stops and manual fixes', async () => {
  await using t = await createTestServices();
  const { reviews, projects, jobs, queue } = t.services;
  const work = await setup(t, { template: 'Read our code' });
  await reviews.tick();
  const [review] = await queue.list();
  assert.match(review.prompt, /Read our code/);
  await projects.update(work.projectId, {
    providerOverrides: { review: { enabled: false } },
  });
  await finish(t, changes);
  await reviews.tick();
  const paused = await jobs.get(work.id);
  assert.equal(paused.autopilot?.status, 'reviewing');
  await reviews.stop(review.id);
  await projects.update(work.projectId, { providerOverrides: {} });
  await reviews.tick();
  const stopped = await jobs.get(work.id);
  assert.equal(stopped.autopilot?.status, 'stopped');
  await assert.rejects(
    projects.update(work.projectId, {
      providerOverrides: { review: { maxRounds: 0 } },
    })
  );
});

it('leaves blockers for manual work when auto-fix is disabled', async () => {
  await using t = await createTestServices();
  const work = await setup(t, { autoFix: false });
  await t.services.reviews.tick();
  await finish(t, changes);
  await t.services.reviews.tick();
  const root = await t.services.jobs.get(work.id);
  assert.equal(root.autopilot?.status, 'blocked');
});

it('never runs another review against an unchanged fix', async () => {
  await using t = await createTestServices();
  const work = await setup(t);
  const { jobs, reviews, queue } = t.services;
  await reviews.tick();
  await finish(t, changes);
  await reviews.tick();
  await finish(t, 'B1 fixed: check', { commit: head });
  await reviews.tick();
  const root = await jobs.get(work.id);
  assert.equal(root.autopilot?.status, 'needs owner');
  const pending = await queue.list();
  assert.deepEqual(pending, []);
});

it('does not start disabled projects or work stopped before completion', async () => {
  await using t = await createTestServices();
  const { jobs, reviews, queue, projects } = t.services;
  const disabled = await setup(t, { enabled: false });
  await projects.update(disabled.projectId, { providerOverrides: {} });
  const other = await queue.enqueue(
    {
      project: disabled.projectId,
      branch: 'other',
      title: 'work',
      prompt: 'edit',
    },
    by
  );
  await reviews.stop(other.id);
  await finish(t, 'done', { commit: head });
  await reviews.tick();
  const root = await jobs.get(disabled.id);
  assert.equal(root.autopilot, undefined);
  const pending = await queue.list();
  assert.deepEqual(pending, []);
});

/** @param {TestServices} t - Test store
 * @param {Job} work - Requested parent
 * @returns {Promise<Job>}
 */
function manualReview(t, work) {
  return t.services.queue.enqueue(
    {
      project: work.projectId,
      kind: 'review',
      title: 'manual',
      prompt: 'inspect',
      parentId: work.id,
    },
    by
  );
}

/**
 * @param {TestServices} t - Test store
 * @returns {Promise<Job>}
 */
async function fail(t) {
  const { queue } = t.services;
  const job = await queue.lease({ nodeId: 'node' });
  assert.ok(job);
  return queue.fail(job.id, job.leaseToken, {
    error: 'failed',
    retryable: false,
  });
}

it('never retries a failed manual review by reusing an older approval', async () => {
  await using t = await createTestServices();
  const work = await setup(t);
  const { reviews, queue, jobs } = t.services;
  const earlier = await manualReview(t, work);
  await finish(t, approved);
  const failed = await manualReview(t, work);
  await fail(t);
  await reviews.tick();
  await reviews.tick();
  await awaitRetry(t, 15000);
  await reviews.tick();
  const root = await jobs.get(work.id);
  assert.equal(root.autopilot?.history?.[0].reviewId, failed.id);
  assert.equal(root.autopilot?.status, 'reviewing');
  const [fresh] = await queue.list();
  assert.ok(fresh && fresh.id !== earlier.id && fresh.id !== failed.id);
});

it('reconsiders a review superseded between completion and the decision', async () => {
  await using t = await createTestServices();
  const work = await setup(t);
  const { reviews, jobs } = t.services;
  await reviews.tick();
  await finish(t, approved);
  const replacement = await manualReview(t, work);
  await finish(t, changes);
  await reviews.tick();
  await reviews.tick();
  const root = await jobs.get(work.id);
  assert.equal(root.autopilot?.history?.[0].reviewId, replacement.id);
  assert.equal(root.autopilot?.status, 'fixing');
});

for (const state of ['review cancelled', 'needs owner', 'paused']) {
  it(`accepts a pinned replacement review when the loop is ${state}`, async () => {
    await using t = await createTestServices();
    const work = await setup(t, { maxRounds: 1, autoFix: false });
    const { reviews, queue, jobs, approvals, kv } = t.services;
    await reviews.tick();
    const [first] = await queue.list();
    if (state === 'review cancelled') {
      await queue.cancel(first.id, by);
    } else {
      await finish(t, changes);
    }
    await reviews.tick();
    if (state === 'paused') {
      await reviews.control(work.id, 'pause');
    }
    const before = await jobs.get(work.id);
    assert.equal(before.autopilot?.status, state);
    assert.equal(before.autopilot?.reviewId, first.id);

    const replacement = await manualReview(t, work);
    if (state === 'paused') {
      const paused = await jobs.get(work.id);
      assert.equal(paused.autopilot?.status, 'paused');
      const held = await queue.lease({ nodeId: 'node' });
      assert.equal(held, null);
      await reviews.control(work.id, 'resume');
    }
    const completed = await finish(t, approved);
    assert.equal(completed.id, replacement.id);
    assert.equal(completed.metadata.reviewedSha, head);
    await reviews.tick();
    await reviews.tick();

    const root = await jobs.get(work.id);
    assert.equal(root.autopilot?.status, 'approved');
    assert.equal(root.autopilot?.reviewId, replacement.id);
    assert.equal(root.autopilot?.approvedSha, head);
    assert.equal(root.autopilot?.approvalId, undefined);
    if (state !== 'review cancelled') {
      assert.ok(before.autopilot?.approvalId);
      const withdrawn = await approvals.get(before.autopilot.approvalId);
      assert.equal(withdrawn.state, 'cancelled');
    }
    const [key] = await kv.keys('merge.reviews');
    const enrollment = await kv.get('merge.reviews', key);
    assert.equal(enrollment.review, replacement.id);
    assert.equal(enrollment.head, head);
  });
}

/** Arrange a loop whose tracked review is missing or out of date.
 * @param {TestServices} t - Test store
 * @param {string} scenario - How the loop reached its hold
 * @returns {Promise<{ work: Job, target: Job, commit: string }>}
 */
async function prepareReplacement(t, scenario) {
  const maxRounds = scenario === 'legacy owner request' ? 1 : 2;
  const work = await setup(t, { maxRounds });
  const { reviews, queue } = t.services;
  await reviews.tick();
  if (scenario === 'legacy cancellation') {
    const [first] = await queue.list();
    await queue.cancel(first.id, by);
  } else {
    await finish(t, changes);
  }
  await reviews.tick();
  if (scenario.startsWith('legacy')) {
    return { work, target: work, commit: head };
  }
  const unchanged = scenario === 'unchanged fix while paused';
  const commit = unchanged ? head : next;
  const target = await finish(t, unchanged ? 'B1 fixed: check' : 'fixed', {
    commit,
  });
  await reviews.tick();
  if (unchanged) {
    await reviews.control(work.id, 'pause');
  }
  return { work, target, commit };
}

for (const scenario of [
  'legacy cancellation',
  'legacy owner request',
  'incomplete fix',
  'unchanged fix while paused',
  'replacement with blockers',
]) {
  it(`reconciles an untracked pinned review after ${scenario}`, async () => {
    await using t = await createTestServices();
    const { work, target, commit } = await prepareReplacement(t, scenario);
    const { reviews, queue, jobs, approvals } = t.services;
    const prior = await jobs.get(work.id);
    const legacy = scenario.startsWith('legacy');
    if (legacy) {
      // Simulate enqueue on a daemon that did not attach replacements.
      await t.store.run('UPDATE jobs SET review_status=NULL WHERE id=?', [
        work.id,
      ]);
    }
    const replacement = await manualReview(t, target);
    if (legacy) {
      assert.ok(prior.autopilot?.status);
      await t.store.run('UPDATE jobs SET review_status=? WHERE id=?', [
        prior.autopilot.status,
        work.id,
      ]);
    }
    if (scenario === 'unchanged fix while paused') {
      const held = await queue.lease({ nodeId: 'node' });
      assert.equal(held, null);
      await reviews.control(work.id, 'resume');
    }
    const hasBlockers = scenario === 'replacement with blockers';
    const report = hasBlockers
      ? changes.replace(head, commit)
      : `VERDICT: APPROVED ${commit}`;
    const completed = await finish(t, report, { baseCommit: commit });
    assert.equal(completed.id, replacement.id);
    const restarted = restartServices(t);
    await restarted.reviews.tick();
    await restarted.reviews.tick();
    const root = await jobs.get(work.id);
    const pilot = root.autopilot;
    assert.ok(pilot);
    assert.equal(pilot.reviewId, replacement.id);
    assert.equal(pilot.history?.at(-1)?.reviewId, replacement.id);
    assert.equal(pilot.status, hasBlockers ? 'needs owner' : 'approved');
    if (prior.autopilot?.approvalId) {
      const withdrawn = await approvals.get(prior.autopilot.approvalId);
      assert.equal(withdrawn.state, 'cancelled');
    }
    if (hasBlockers) {
      assert.ok(pilot.approvalId);
      const request = await approvals.get(pilot.approvalId);
      assert.equal(request.detail.reviewId, replacement.id);
      assert.match(request.summary, /Cannot queue.*pushed work/);
      assert.deepEqual(request.detail.choices, ['another', 'three', 'cancel']);
    } else {
      assert.equal(pilot.approvalId, undefined);
      assert.equal(pilot.approvedSha, commit);
    }
  });
}

for (const state of ['denied', 'expired', 'cancelled']) {
  for (const legacy of [false, true]) {
    it(`honors an owner request that was ${state} before adopting a ${legacy ? 'completed legacy' : 'queued'} replacement`, async () => {
      await using t = await createTestServices();
      const { work, target, commit } = await prepareReplacement(
        t,
        legacy ? 'legacy owner request' : 'incomplete fix'
      );
      const { reviews, jobs, approvals, kv } = t.services;
      const prior = await jobs.get(work.id);
      assert.equal(prior.autopilot?.status, 'needs owner');
      const approvalId = prior.autopilot?.approvalId;
      assert.ok(approvalId);

      if (legacy) {
        // The older daemon could complete a reviewer without attaching it.
        await t.store.run('UPDATE jobs SET review_status=NULL WHERE id=?', [
          work.id,
        ]);
        await manualReview(t, target);
        await t.store.run(
          "UPDATE jobs SET review_status='needs owner' WHERE id=?",
          [work.id]
        );
        await finish(t, approved);
      }

      await reviews.control(work.id, 'pause');
      if (state === 'denied') {
        await approvals.decide(approvalId, {
          by: 'owner',
          via: 'web',
          roles: ['owner'],
          approve: false,
        });
      } else if (state === 'expired') {
        t.clock.advance(86_400_000);
        await approvals.expireDue();
      } else {
        await approvals.cancel(approvalId, { by: 'owner' });
      }

      if (!legacy) {
        await manualReview(t, target);
      }
      const paused = await jobs.get(work.id);
      if (paused.autopilot?.status === 'paused') {
        await reviews.control(work.id, 'resume');
      }
      if (!legacy) {
        await finish(t, `VERDICT: APPROVED ${commit}`, { baseCommit: commit });
      }
      await reviews.tick();
      await reviews.tick();
      const root = await jobs.get(work.id);
      assert.equal(root.autopilot?.status, 'stopped');
      assert.equal(root.autopilot?.approvalId, undefined);
      const decision = await approvals.get(approvalId);
      assert.equal(decision.state, state);
      const entries = await kv.keys('merge.reviews');
      assert.deepEqual(entries, []);
    });
  }
}

it('keeps a stuck series closed despite a manual retry', async () => {
  await using t = await createTestServices();
  const work = await setup(t);
  const { reviews, queue, jobs } = t.services;
  await reviews.tick();
  await fail(t);
  await reviews.tick();
  await awaitRetry(t, 15000);
  await fail(t);
  await reviews.tick();
  await awaitRetry(t, 30000);
  const last = await fail(t);
  await reviews.tick();
  const failed = await jobs.get(work.id);
  assert.equal(failed.autopilot?.status, 'stuck');
  await queue.retry(last.id, by);
  await finish(t, approved);
  await reviews.tick();
  const root = await jobs.get(work.id);
  assert.equal(root.autopilot?.status, 'stuck');
});

it('prefers a reactivated review over a newer completed approval', async () => {
  await using t = await createTestServices();
  const work = await setup(t);
  const { reviews, queue, jobs } = t.services;
  const first = await manualReview(t, work);
  await fail(t);
  await manualReview(t, work);
  await finish(t, approved);
  await queue.retry(first.id, by);
  await reviews.tick();
  const root = await jobs.get(work.id);
  assert.equal(root.autopilot?.reviewId, first.id);
});

for (const action of /** @type {const} */ (['retry', 'resume'])) {
  it(`continues the current automatic fix after ${action}`, async () => {
    await using t = await createTestServices();
    const work = await setup(t);
    const { queue, reviews, jobs } = t.services;
    await reviews.tick();
    await finish(t, changes);
    await reviews.tick();
    const [fix] = await queue.list();
    if (action === 'retry') {
      await fail(t);
    } else {
      await queue.cancel(fix.id, by);
    }
    await reviews.tick();
    await queue[action](fix.id, by);
    const root = await jobs.get(work.id);
    assert.equal(root.autopilot?.status, 'fixing');
    await finish(t, 'B1 fixed: opens job safely', { commit: next });
    await reviews.tick();
    const [verify] = await queue.list();
    assert.equal(verify.parentId, fix.id);
    assert.equal(verify.metadata.reviewCommit, next);
  });

  it(`rejoins a cancelled review on ${action} unless permanently stopped`, async () => {
    await using t = await createTestServices();
    const work = await setup(t);
    const { queue, reviews, jobs } = t.services;
    await reviews.tick();
    const [review] = await queue.list();
    await queue.cancel(review.id, by);
    await reviews.tick();
    await queue[action](review.id, by);
    const root = await jobs.get(work.id);
    assert.equal(root.autopilot?.status, 'reviewing');
    await queue.cancel(review.id, by);
    await reviews.tick();
    await reviews.stop(work.id);
    await queue[action](review.id, by);
    await finish(t, approved);
    await reviews.tick();
    const stopped = await jobs.get(work.id);
    assert.equal(stopped.autopilot?.status, 'stopped');
  });

  it(`checks the underlying parent on review ${action} even for legacy rows`, async () => {
    await using t = await createTestServices();
    const work = await setup(t);
    const { queue } = t.services;
    const first = await manualReview(t, work);
    await finish(t, approved);
    const nested = await manualReview(t, first);
    await queue.cancel(nested.id, by);
    await t.store.run('UPDATE jobs SET parent_id=? WHERE id=?', [
      first.id,
      nested.id,
    ]);
    const direct = await manualReview(t, work);
    await assert.rejects(queue[action](nested.id, by), /already covers/);
    await queue.cancel(direct.id, by);
    const resumed = await queue[action](nested.id, by);
    assert.equal(resumed.parentId, work.id);
  });
}

it('records and adopts a review of a review under the canonical work id', async () => {
  await using t = await createTestServices();
  const work = await setup(t);
  const first = await manualReview(t, work);
  await assert.rejects(manualReview(t, first), /already covers/);
  await finish(t, changes);
  const nested = await manualReview(t, first);
  assert.equal(nested.parentId, work.id);
  await assert.rejects(manualReview(t, work), /already covers/);
  await t.services.reviews.tick();
  const root = await t.services.jobs.get(work.id);
  assert.equal(root.autopilot?.reviewId, nested.id);
});

for (const child of ['fix', 'review']) {
  it(`continues a ${child} retried while the series is paused`, async () => {
    await using t = await createTestServices();
    const work = await setup(t);
    const { queue, reviews, jobs } = t.services;
    await reviews.tick();
    if (child === 'fix') {
      await finish(t, changes);
      await reviews.tick();
      await fail(t);
    } else {
      const [job] = await queue.list();
      await queue.cancel(job.id, by);
    }
    await reviews.tick();
    const before = await jobs.get(work.id);
    const id =
      child === 'fix' ? before.autopilot?.workId : before.autopilot?.reviewId;
    assert.ok(id);
    await reviews.control(work.id, 'pause');
    await queue.retry(id, by);
    const held = await queue.lease({ nodeId: 'node' });
    assert.equal(held, null);
    await reviews.control(work.id, 'resume');
    if (child === 'fix') {
      await finish(t, 'B1 fixed: opens job safely', { commit: next });
      await reviews.tick();
      const [verify] = await queue.list();
      assert.equal(verify?.metadata.reviewCommit, next);
      await finish(t, `VERDICT: APPROVED ${next}`, { baseCommit: next });
    } else {
      await finish(t, approved);
    }
    await reviews.tick();
    const after = await jobs.get(work.id);
    assert.equal(after.autopilot?.approvedSha, child === 'fix' ? next : head);
  });
}

for (const [hold, legacy] of [
  ['pause', false],
  ['global pause', false],
  ['cancel', false],
  ['global pause', true],
  ['cancel', true],
]) {
  it(`applies ${hold} to a matching manual reviewer before the first tick (legacy ${legacy})`, async () => {
    await using t = await createTestServices();
    const work = await setup(t);
    const { queue, reviews, settings, jobs } = t.services;
    const manual = await manualReview(t, work);
    assert.equal(manual.autopilot?.root, work.id);
    if (legacy) {
      await t.store.run('UPDATE jobs SET review_root=NULL WHERE id=?', [
        manual.id,
      ]);
    }
    if (hold === 'global pause') {
      await settings.update('swarm', { review: { paused: true } }, by);
    } else {
      await reviews.control(work.id, hold === 'cancel' ? 'cancel' : 'pause');
    }
    const held = await queue.lease({ nodeId: 'node' });
    assert.equal(held, null);
    if (hold === 'cancel') {
      const cancelled = await jobs.get(manual.id);
      assert.equal(cancelled.state, 'cancelled');
    }
  });
}

for (const provider of ['claude', null, 'invalid-provider']) {
  it(`completes work with stored review provider ${provider}`, async () => {
    await using t = await createTestServices();
    const { queue, projects } = t.services;
    const work = await setup(t, {}, 'first');
    const job = await queue.enqueue(
      {
        project: work.projectId,
        title: 'work',
        prompt: 'edit',
        branch: 'second',
      },
      by
    );
    const lease = await queue.lease({ nodeId: 'node' });
    assert.equal(lease?.id, job.id);
    await t.store.run('UPDATE projects SET provider_overrides=? WHERE id=?', [
      JSON.stringify({ review: { enabled: false, provider } }),
      work.projectId,
    ]);
    const result = await queue.complete(job.id, lease.leaseToken, {
      resultText: 'done',
      metadata: { commit: head },
    });
    assert.equal(result.state, 'succeeded');
    assert.equal(result.autopilot, undefined);
    if (provider === 'invalid-provider') {
      const damaged = await projects.invalidSettings();
      assert.deepEqual(damaged, ['demo']);
    } else {
      const [project] = await projects.list();
      assert.equal(project?.id, work.projectId);
      assert.deepEqual(project.providerOverrides.review, {
        enabled: false,
        ...(provider && { reviewer: { provider } }),
      });
      const edited = await projects.update(work.projectId, {
        setupCommand: 'npm ci',
      });
      assert.equal(edited.setupCommand, 'npm ci');
    }
  });
}

for (const [phase, action] of /** @type {const} */ ([
  ['fix', 'retry'],
  ['review', 'retry'],
  ['review', 'resume'],
])) {
  it(`continues the current ${phase} after ${action} during a pause`, async () => {
    await using t = await createTestServices();
    const work = await setup(t);
    const { queue, reviews, jobs } = t.services;
    await reviews.tick();
    if (phase === 'fix') {
      await finish(t, changes);
      await reviews.tick();
      await fail(t);
    } else {
      const [review] = await queue.list();
      await queue.cancel(review.id, by);
    }
    await reviews.tick();
    const root = await jobs.get(work.id);
    const child =
      phase === 'fix' ? root.autopilot?.workId : root.autopilot?.reviewId;
    assert.ok(child);
    await reviews.control(work.id, 'pause');
    await queue[action](child, by);
    const idle = await queue.lease({ nodeId: 'node' });
    assert.equal(idle, null);
    await reviews.control(work.id, 'resume');
    if (phase === 'fix') {
      await finish(t, 'B1 fixed: opens job safely', { commit: next });
      await reviews.tick();
    }
    await finish(t, `VERDICT: APPROVED ${phase === 'fix' ? next : head}`, {
      baseCommit: phase === 'fix' ? next : head,
    });
    await reviews.tick();
    const done = await jobs.get(work.id);
    assert.equal(done.autopilot?.status, 'approved');
  });
}

for (const action of ['pause', 'global pause', 'cancel']) {
  it(`applies ${action} to a matching review queued before the first tick`, async () => {
    await using t = await createTestServices();
    const work = await setup(t);
    const { jobs, queue, reviews, settings } = t.services;
    const manual = await manualReview(t, work);
    if (action === 'global pause') {
      await settings.update('swarm', { review: { paused: true } }, by);
    } else {
      await reviews.control(work.id, action === 'cancel' ? 'cancel' : 'pause');
    }
    const job = await jobs.get(manual.id);
    const idle = await queue.lease({ nodeId: 'node' });
    assert.equal(idle, null);
    assert.equal(job.state, action === 'cancel' ? 'cancelled' : 'queued');
  });
}

for (const target of [undefined, null, 'release']) {
  it(`leases pinned reviews with target ${target ?? String(target)}`, async () => {
    await using t = await createTestServices();
    const work = await setup(t);
    const { queue } = t.services;
    await t.store.run('UPDATE jobs SET base_ref=? WHERE id=?', [
      'maintenance',
      work.id,
    ]);
    const child = await manualReview(t, work);
    await t.store.run('UPDATE jobs SET metadata=? WHERE id=?', [
      JSON.stringify({ ...child.metadata, reviewBaseRef: target }),
      child.id,
    ]);
    const lease = await queue.lease({ nodeId: 'node' });
    assert.equal(lease?.baseRef, head);
    assert.equal(
      lease?.metadata.reviewBaseRef,
      target === undefined ? 'maintenance' : target
    );
  });
}

it('ends the loop of a job that changed nothing without a review', async () => {
  await using t = await createTestServices();
  const work = await setup(t, {}, 'topic', {
    checkout: { commit: head, baseCommit: head, committed: false },
  });
  const { reviews, queue, jobs } = t.services;
  await reviews.tick();
  const queued = await queue.list();
  assert.deepEqual(queued, []);
  const done = await jobs.get(work.id);
  assert.equal(done.autopilot?.status, 'stopped');
  const reason = 'The job changed nothing, so there is nothing to review.';
  assert.equal(done.autopilot?.reason, reason);
  const alert = t.eventsOf('alert').at(-1)?.data;
  assert.equal(alert?.text, reason);
  assert.equal(alert?.level, 'info');
  assert.equal(alert?.cta, null);
});

it('still reviews work that is on the target already', async () => {
  await using t = await createTestServices();
  const work = await setup(t, {}, 'topic', {
    checkout: { commit: head, baseCommit: next, committed: false },
  });
  await t.services.reviews.tick();
  const [review] = await t.services.queue.list();
  assert.equal(review.parentId, work.id);
});

it('follows a fix to the branch of its own that it was pushed to', async () => {
  await using t = await createTestServices();
  const checkout = {
    commit: head,
    pushed: true,
    mergeBranch: 'elsewhere',
    pullRequest: { number: 12, state: 'merged' },
  };
  const work = await setup(t, {}, 'topic', { checkout });
  const { reviews, queue, jobs } = t.services;
  await reviews.tick();
  await finish(t, changes);
  await reviews.tick();
  const [fix] = await queue.list();
  assert.equal(fix.branch, 'topic');
  const own = `vespiary/${fix.id}-r1`;
  const fixed = await finish(t, 'B1 fixed: opens job safely', {
    commit: next,
    pushed: true,
    mergeBranch: own,
    landedTip: head,
  });
  assert.equal(fixed.branch, own);
  await reviews.tick();
  const [verify] = await queue.list();
  assert.ok(verify.prompt.includes(`Review ${own} at ${next}`));

  // The branch of the landed work no longer says anything about its fixes.
  await reviews.observe(work.projectId, 'topic', head);
  await finish(t, changes.replace(head, next), { baseCommit: next });
  await reviews.tick();
  const [second] = await queue.list();
  assert.equal(second.branch, own);
  const last = 'c'.repeat(40);
  await finish(t, 'B1 fixed: opens job safely', {
    commit: last,
    pushed: true,
    mergeBranch: own,
  });
  await reviews.tick();
  await reviews.observe(work.projectId, 'topic', head);
  await finish(t, `VERDICT: APPROVED ${last}`, { baseCommit: last });
  await reviews.tick();
  await reviews.observe(work.projectId, 'topic', null);
  const done = await jobs.get(work.id);
  assert.equal(done.branch, 'topic');
  assert.equal(done.autopilot?.status, 'approved');
  const latest = await jobs.latestRound(done);
  assert.equal(latest.id, second.id);
  const again = await queue.rerunInput(fix.id);
  assert.equal(again.branch, null);

  // The merged pull request was on the other branch.
  await reviews.observe(work.projectId, own, null);
  const gone = await jobs.get(work.id);
  assert.equal(gone.autopilot?.status, 'superseded');
});

for (const [name, opened, mergedAt, status] of /** @type {const} */ ([
  ['keeps the approval of a ', [true, true], '2026-12-19', 'approved'],
  // A satellite pushes its fix, but has no pull request on record.
  ['finds the work with the ', [true, false], '2026-12-19', 'approved'],
  ['finds the fix with the ', [false, true, false], '2026-12-19', 'approved'],
  ['dismisses the approval of an un', [true], null, 'superseded'],
])) {
  it(`${name}merged pull request once its branch is deleted`, async () => {
    await using t = await createTestServices();
    const { reviews, queue, jobs, kv, projects, git } = t.services;
    const source = 'https://github.com/acme/demo.git';
    const project = await projects.create({
      name: 'demo',
      sourceKind: 'git',
      source,
      defaultBranch: 'main',
      providerOverrides: { review: { convergence: 'strict' } },
    });
    await git.createAccount({
      label: 'gh',
      host: 'github.com',
      hostType: 'github',
      method: 'token',
      secret: 'fake',
      isDefault: true,
    });
    const work = await queue.enqueue(
      { project: project.id, title: 'work', prompt: 'edit', branch: 'topic' },
      by
    );
    const pull = { number: 12, state: 'open' };
    for (const [round, hasPull] of opened.entries()) {
      const commit = String(round + 1).repeat(40);
      const job = await finish(t, 'B1 fixed: opens job safely', {
        commit,
        pushed: true,
        ...(hasPull && { pullRequest: pull }),
      });
      if (hasPull) {
        await kv.set('git-pulls', job.id, {
          source,
          project: project.id,
          branch: 'topic',
          number: 12,
        });
      }
      await reviews.tick();
      const verdict =
        round === opened.length - 1
          ? `VERDICT: APPROVED ${commit}`
          : changes.replace(head, commit);
      await finish(t, verdict, { baseCommit: commit });
      await reviews.tick();
    }
    const reviewed = await jobs.get(work.id);
    assert.equal(reviewed.autopilot?.status, 'approved');

    const api = 'https://api.github.com/repos/acme/demo';
    const host = createFakeHost({
      [`GET ${api}/branches/topic`]: { status: 404 },
      [`GET ${api}/pulls/12`]: {
        body: {
          number: 12,
          state: 'closed',
          merged_at: mergedAt,
          head: { sha: head, ref: 'topic' },
          base: { ref: 'main' },
        },
      },
    });
    await refreshPulls(
      /** @type {Parameters<typeof refreshPulls>[0]} */ (
        /** @type {unknown} */ ({
          ...t,
          host: hostDeps(t, host),
          isLeader: () => true,
        })
      )
    );
    assert.ok(host.calls.some(call => call.url.endsWith('/branches/topic')));
    const done = await jobs.get(work.id);
    assert.equal(done.autopilot?.status, status);
  });
}

for (const [name, landedTip, tip] of /** @type {const} */ ([
  ['landed and then got a new commit', head, 'c'.repeat(40)],
  ['never landed and has a new commit', undefined, 'c'.repeat(40)],
  ['never landed and was deleted', undefined, null],
])) {
  it(`dismisses the approval of a fix that left a branch which ${name}`, async () => {
    await using t = await createTestServices();
    const work = await setup(t, {}, 'topic', {
      checkout: { commit: head, pushed: true },
    });
    const { reviews, queue, jobs } = t.services;
    await reviews.tick();
    await finish(t, changes);
    await reviews.tick();
    const [fix] = await queue.list();
    await finish(t, 'B1 fixed: opens job safely', {
      commit: next,
      pushed: true,
      mergeBranch: `vespiary/${fix.id}-r1`,
      landedTip,
    });
    await reviews.tick();
    await finish(t, `VERDICT: APPROVED ${next}`, { baseCommit: next });
    await reviews.tick();
    const approval = await jobs.get(work.id);
    assert.equal(approval.autopilot?.status, 'approved');
    await reviews.observe(work.projectId, 'topic', tip);
    const done = await jobs.get(work.id);
    assert.equal(done.autopilot?.status, 'superseded');
  });
}

for (const diagnostic of ['prompt', 'runner error', 'output']) {
  it(`tries one independent model after a provider declines the ${diagnostic}`, async () => {
    await using t = await createTestServices();
    const root = await setup(t, {
      reviewer: { provider: 'codex', model: 'gpt-5' },
    });
    const { reviews, settings, jobs, queue } = t.services;
    await settings.update('swarm', { fallbacks: ['codex:gpt-5', 'claude'] });
    await reviews.tick();
    if (diagnostic !== 'output') {
      const first = await queue.lease({ nodeId: 'node' });
      assert.ok(first);
      await queue.fail(first.id, first.leaseToken, {
        error:
          diagnostic === 'runner error'
            ? 'the agent reported an error: exit code 1: Your prompt was flagged as a possible security risk.: provider stderr'
            : 'Your prompt was flagged as a possible security risk.',
        retryable: false,
      });
    } else {
      await finish(
        t,
        'The provider refused this output due to a policy violation.'
      );
    }
    await reviews.tick();
    await awaitRetry(t, 15000);
    const [retry] = await queue.list({ state: 'queued' });
    assert.equal(retry.provider, 'claude');
    assert.equal(retry.metadata.reviewCommit, head);
    assert.equal(retry.mode, 'ro');
    assert.equal(retry.metadata.reviewRound, 1);
    assert.doesNotMatch(retry.prompt, /invalid structured findings/);
    await finish(
      t,
      diagnostic !== 'output' ? approved : 'content_policy_violation'
    );
    await reviews.tick();
    t.clock.advance(60000);
    await reviews.tick();
    const saved = await jobs.get(root.id);
    if (diagnostic !== 'output') {
      assert.equal(saved.autopilot?.approvedSha, head);
    } else {
      assert.equal(saved.autopilot?.status, 'stuck');
      assert.equal(saved.autopilot?.approvedSha, undefined);
    }
    const pending = await queue.list({ state: 'queued' });
    assert.deepEqual(pending, []);
  });
}

it('asks the owner when no independent model can take a refused review', async () => {
  await using t = await createTestServices();
  const root = await setup(t);
  const { reviews, jobs, queue } = t.services;
  await reviews.tick();
  await finish(t, 'Prompt or output flagged as a possible security risk.');
  await reviews.tick();
  await awaitRetry(t, 15000);
  const saved = await jobs.get(root.id);
  assert.equal(saved.autopilot?.status, 'needs owner');
  assert.match(saved.autopilot?.reason ?? '', /independent model/);
  const pending = await queue.list({ state: 'queued' });
  assert.deepEqual(pending, []);
});

for (const reported of ['gpt-5-2025-08-07', 'gpt-5']) {
  it(`skips configured and reported Codex targets after refusal (${reported})`, async () => {
    await using t = await createTestServices();
    await setup(t, { reviewer: { provider: 'codex', model: 'gpt-5' } });
    const { reviews, settings, queue } = t.services;
    await settings.update('swarm', {
      fallbacks: [...new Set(['codex:gpt-5', `codex:${reported}`, 'claude'])],
    });
    await reviews.tick();
    await finish(t, 'content_policy_violation', {
      baseCommit: head,
      model: reported,
    });
    await reviews.tick();
    await awaitRetry(t, 15000);
    const [retry] = await queue.list({ state: 'queued' });
    assert.equal(retry.provider, 'claude');
  });
}

for (const [alternate, stored] of [
  ['owner', 'persisted targets'],
  ['Copilot swarm default', 'persisted targets'],
  ['Copilot explicit fallback', 'persisted targets'],
  ['claude on another node', 'persisted targets'],
  ['owner', 'legacy predecessor ID'],
]) {
  it(`keeps refused Codex excluded at lease time when Claude signs out (${alternate}, ${stored})`, async () => {
    await using t = await createTestServices();
    const root = await setup(t, {
      reviewer: { provider: 'codex', model: 'gpt-5' },
    });
    const { reviews, settings, queue, jobs, nodes } = t.services;
    await nodes.register({
      id: 'node',
      name: 'box',
      role: 'member',
      version: '1',
    });
    if (alternate === 'claude on another node') {
      await nodes.register({
        id: 'other',
        name: 'other box',
        role: 'member',
        version: '1',
      });
    }
    await settings.update('swarm', {
      fallbacks: [
        'codex:gpt-5',
        'claude',
        ...(alternate === 'Copilot explicit fallback' ? ['copilot'] : []),
      ],
      ...(alternate === 'Copilot swarm default' && { provider: 'copilot' }),
    });
    await reviews.tick();
    await finish(t, 'content_policy_violation', {
      baseCommit: head,
      model: 'gpt-5-2025-08-07',
    });
    await reviews.tick();
    await awaitRetry(t, 15000);
    const [retry] = await queue.list({ state: 'queued' });
    assert.equal(retry.provider, 'claude');
    if (stored === 'legacy predecessor ID') {
      await t.store.run(
        "UPDATE jobs SET metadata = json_remove(metadata, '$.refusalTargets') WHERE id = ?",
        [retry.id]
      );
    }
    const restarted = restartServices(t);
    const lease = await restarted.queue.lease({
      nodeId: 'node',
      signedOut: ['claude'],
    });
    if (alternate === 'owner') {
      assert.equal(lease, null);
      await restarted.reviews.tick();
      const saved = await jobs.get(root.id);
      assert.equal(saved.autopilot?.status, 'needs owner');
      assert.match(saved.autopilot?.reason ?? '', /independent model/);
    } else if (alternate === 'claude on another node') {
      assert.equal(lease, null);
      await restarted.reviews.tick();
      const other = await restarted.queue.lease({ nodeId: 'other' });
      assert.equal(other?.id, retry.id);
      assert.equal(other?.provider, 'claude');
    } else {
      assert.equal(lease?.id, retry.id);
      assert.equal(lease?.provider, 'copilot');
    }
  });
}

for (const [scenario, initialOffer, provider, ready] of /** @type {const} */ ([
  ['satellite-only Claude', 'ready satellite', 'claude', true],
  ['Claude signed out before dispatch', 'signed out', null, false],
  ['Claude terms pending before dispatch', 'terms pending', null, false],
  ['standalone Grok replaces Claude', 'ready', 'grok', true],
  [
    'standalone Grok replaces Claude with legacy exclusions',
    'ready',
    'grok',
    true,
  ],
  ['standalone Grok terms pending', 'ready', 'grok', false],
  [
    'standalone Grok terms pending with legacy exclusions',
    'ready',
    'grok',
    false,
  ],
  [
    'standalone Grok terms pending with a signed-out primary account',
    'ready',
    'grok',
    false,
  ],
  ['Perplexity Sonar cannot review', 'ready', 'perplexity', false],
])) {
  it(`routes a refusal retry with the worker offer (${scenario})`, async () => {
    await using t = await createTestServices();
    const root = await setup(t, {
      reviewer: { provider: 'codex', model: 'gpt-5' },
    });
    const { reviews, settings, queue, jobs, nodes, accounts } = t.services;
    await settings.update('swarm', { provider: 'codex', fallbacks: [] });
    if (initialOffer !== 'ready') {
      await settings.update('providers', { claude: { enabled: false } });
    }
    await reviews.tick();
    await finish(t, 'content_policy_violation');
    await reviews.tick();
    const worker = await nodes.register({
      id: 'sat',
      name: 'review satellite',
      role: 'satellite',
      version: '1',
    });
    const offer = {
      nodeId: worker.id,
      noFileProjects: true,
      unavailable: {
        ...unavailableExcept('claude'),
        ...(initialOffer === 'signed out' && {
          claude: 'is signed out',
        }),
      },
      pendingTerms: initialOffer === 'terms pending' ? ['claude'] : [],
    };
    const idle = await queue.lease(offer);
    assert.equal(idle, null);
    await awaitRetry(t, 15000);
    const [retry] = await queue.list({ state: 'queued' });
    if (!provider) {
      assert.equal(retry, undefined);
      const saved = await jobs.get(root.id);
      assert.equal(saved.autopilot?.status, 'needs owner');
      return;
    }
    assert.ok(retry);
    assert.equal(retry.provider, 'claude');
    const fleet = [worker];
    if (scenario.endsWith('legacy exclusions')) {
      await t.store.run(
        "UPDATE jobs SET metadata = json_remove(metadata, '$.refusalTargets') WHERE id = ?",
        [retry.id]
      );
    }
    if (scenario.endsWith('primary account')) {
      const account = await reviewedAccount(t.services, {
        provider: 'claude',
        label: 'primary',
        authKind: 'api_key',
        secret: 'test',
      });
      await accounts.setError(account.id, 'Authentication failed');
      const resolved = await accounts.resolve('claude');
      assert.match(resolved.reason ?? '', /signed out/);
      await queue.setNode(retry.id, worker.id, by);
      const other = await nodes.register({
        id: 'other',
        name: 'other',
        role: 'member',
        version: '1',
      });
      fleet.push(other);
    }
    const pending = scenario.includes('Grok terms pending');
    const nextOffer = {
      ...offer,
      // The refused Codex is also ready and must remain excluded.
      unavailable: {
        ...unavailableExcept('codex', provider),
        ...(provider !== 'claude' && { claude: 'is signed out' }),
      },
      pendingTerms: pending ? ['grok'] : [],
    };
    const { satelliteReady, held } = satelliteReadiness(nextOffer.pendingTerms);
    const recorded = await queue.lease({ ...nextOffer, capacity: 0 });
    assert.equal(recorded, null);
    await assertWorkerOfferHolds(queue, retry.id, fleet, { ready, pending });
    const lease = await queue.lease({ ...nextOffer, satelliteReady });
    assert.equal(Boolean(lease), ready);
    if (lease) {
      assert.equal(lease.id, retry.id);
      assert.equal(lease.provider, provider);
      assert.equal(lease.mode, 'ro');
      assert.equal(lease.accountId, null);
    }
    if (pending) {
      assert.deepEqual([...held], ['grok']);
      const queued = await jobs.get(retry.id);
      assert.equal(queued.state, 'queued');
      await reviews.tick();
      const series = await jobs.get(root.id);
      assert.equal(series.autopilot?.status, 'reviewing');
      const resumed = await queue.lease({ ...nextOffer, pendingTerms: [] });
      assert.equal(resumed?.id, retry.id);
      assert.equal(resumed.provider, 'grok');
      const clear = await queue.holds([worker]);
      assert.equal(clear.total, 0);
    }
  });
}

/** @param {Services['queue']} queue - Queue
 * @param {string} id - Refusal retry
 * @param {NodeInfo[]} fleet - Live workers
 * @param {{ready:boolean,pending:boolean}} offer - Expected availability */
async function assertWorkerOfferHolds(queue, id, fleet, { ready, pending }) {
  const hold = await queue.jobHold(id, fleet);
  const summary = await queue.holds(fleet);
  assert.equal(Boolean(hold), !ready);
  assert.equal(summary.total, ready ? 0 : 1);
  if (pending) {
    const reason = 'Grok account terms need review on its node';
    assert.equal(hold, reason);
    assert.deepEqual(summary.reasons, { [reason]: 1 });
    if (fleet.length > 1) {
      assert.deepEqual(
        summary.waiting?.map(item => [item.node.id, item.signedOut]),
        [['sat', false]]
      );
    }
  }
}

for (const state of ['signed out', 'signed out beside Automatic', 'cooldown']) {
  it(`keeps the Claude account pin when routing a refusal retry (${state})`, async () => {
    await using t = await createTestServices();
    const root = await setup(t, {
      reviewer: { provider: 'codex', model: 'gpt-5' },
    });
    const { reviews, settings, queue, jobs, nodes, accounts } = t.services;
    await nodes.register({
      id: 'node',
      name: 'box',
      role: 'member',
      version: '1',
    });
    const pin = await reviewedAccount(t.services, {
      provider: 'claude',
      label: 'reviewer',
      authKind: 'api_key',
      secret: 'test-reviewer',
    });
    await settings.update('swarm', {
      provider: 'copilot',
      fallbacks: ['claude'],
      review: { provider: 'claude', account: pin.id },
    });
    await reviews.tick();
    await finish(t, 'content_policy_violation');
    await reviews.tick();
    await awaitRetry(t, 15000);
    const [retry] = await queue.list({ state: 'queued' });
    assert.equal(retry.accountId, pin.id);

    const until = t.clock.now() + 60000;
    if (state === 'cooldown') {
      await accounts.setCooldown(pin.id, { until, error: 'usage limit' });
    } else {
      await accounts.setError(pin.id, 'Authentication failed');
    }
    if (state === 'signed out beside Automatic') {
      await reviewedAccount(t.services, {
        provider: 'claude',
        label: 'automatic',
        authKind: 'api_key',
        secret: 'test-automatic',
      });
    }
    const reasons = new Map();
    await accountReasons(accounts, reasons);
    assert.equal(
      reasons.get('claude') === 'is signed out',
      state === 'signed out'
    );
    const lease = await queue.lease({
      nodeId: 'node',
      unavailable: Object.fromEntries(reasons),
    });
    assert.equal(lease, null);
    await reviews.tick();
    const saved = await jobs.get(root.id);
    if (state === 'cooldown') {
      assert.equal(saved.autopilot?.status, 'reviewing');
      t.clock.advance(60000);
      const resumed = await queue.lease({ nodeId: 'node', unavailable: {} });
      assert.equal(resumed?.id, retry.id);
      assert.equal(resumed?.accountId, pin.id);
    } else {
      assert.equal(saved.autopilot?.status, 'needs owner');
      assert.match(saved.autopilot?.reason ?? '', /independent model/);
    }
  });
}

for (const [platform, expected] of [
  ['linux', 'claude'],
  [null, 'mlx'],
]) {
  it(`chooses a compatible fallback for work pinned to ${platform ?? 'an unreported platform'} (${expected})`, async () => {
    await using t = await createTestServices();
    const { reviews, settings, queue, nodes } = t.services;
    await nodes.register({
      id: 'node',
      name: 'box',
      role: 'member',
      version: '1',
      platform,
    });
    const checkout = { commit: head, commits: 1, pushed: false };
    await setup(
      t,
      { reviewer: { provider: 'codex', model: 'gpt-5' } },
      'topic',
      {
        checkout,
      }
    );
    await settings.update('providers', { mlx: { enabled: true } });
    await settings.update('swarm', { fallbacks: ['mlx:test-mlx', 'claude'] });
    await reviews.tick();
    await finish(t, 'content_policy_violation');
    await reviews.tick();
    await awaitRetry(t, 15000);
    const [retry] = await queue.list({ state: 'queued' });
    assert.equal(retry.provider, expected);
    assert.equal(retry.nodeAffinity, 'node');
  });
}

for (const [name, report] of [
  [
    'policy violation finding',
    'Release blocker: storing credentials in a public log is a policy violation.',
  ],
  [
    'quoted provider diagnostic',
    'The log ends with:\nYour prompt was flagged as a possible security risk.',
  ],
]) {
  it(`uses the invalid-report retry for a missing verdict (${name})`, async () => {
    await using t = await createTestServices();
    const root = await setup(t, {
      reviewer: { provider: 'codex', model: 'gpt-5' },
    });
    const { reviews, queue, jobs } = t.services;
    await reviews.tick();
    const first = await finish(t, report);
    await reviews.tick();
    await awaitRetry(t, 15000);
    const [retry] = await queue.list({ state: 'queued' });
    assert.equal(retry.provider, 'codex');
    assert.equal(retry.metadata.refusalRetryOf, undefined);
    assert.notEqual(retry.id, first.id);
    const saved = await jobs.get(root.id);
    assert.equal(saved.autopilot?.status, 'reviewing');
  });
}
