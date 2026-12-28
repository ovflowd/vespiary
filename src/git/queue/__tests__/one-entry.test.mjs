import assert from 'node:assert/strict';
import { it } from 'node:test';

import { runAgain } from '#services/queue/rerun.mjs';
import { createTestServices } from '#test/services.mjs';

import { discover } from '../enrollment.mjs';
import { live, prune, supersede } from '../hygiene.mjs';
import { landingHead, readLane, reviewed } from '../state.mjs';
import { enrollment } from './merge-helpers.mjs';

/** @import { Entry } from '../types.d.ts' */

for (const kind of ['rerun', 'fix', 'unrelated']) {
  it(`keeps one live entry per work item after a ${kind} on its own branch`, async () => {
    await using t = await createTestServices();
    const { ctx, p, work, head, input, actor, manual, finish } =
      await enrollment(t, false);
    const { queue } = t.services;
    await manual();
    await finish('APPROVED', { baseCommit: head });
    await discover(ctx);
    let other;
    if (kind === 'rerun') {
      other = await queue.rerun(work.id, actor);
    } else {
      other = await queue.enqueue(
        {
          ...input,
          ...(kind === 'fix'
            ? { parentId: work.id }
            : { metadata: { rerunOf: work.id } }),
        },
        actor
      );
    }
    const next = 'b'.repeat(40);
    await finish('Done', {
      commit: next,
      mergeBranch: `vespiary/${other.id}-r1`,
      pushed: true,
    });
    await queue.enqueue(
      { ...input, kind: 'review', parentId: other.id },
      actor
    );
    await finish('APPROVED', { baseCommit: next });
    await discover(ctx);
    const lane = await readLane(ctx, p);
    assert.deepEqual(
      lane.entries.filter(live).map(e => e.id),
      kind === 'unrelated' ? [work.id, other.id] : [other.id]
    );
    if (kind !== 'unrelated') {
      assert.equal(lane.entries[0].supersededBy, other.id);
    }
  });
}

for (const path of ['supersede', 'prune']) {
  it(`refreshes a pre-upgrade fix of a rerun during ${path}`, async () => {
    await using t = await createTestServices();
    const { ctx, p, work, input, actor, finish } = await enrollment(t, false);
    const { queue, jobs } = t.services;
    const rerun = await queue.rerun(work.id, actor);
    await finish('Done', {
      commit: 'b'.repeat(40),
      mergeBranch: `vespiary/${rerun.id}`,
      pushed: true,
    });

    /** @param {string} parentId - Previous round
     * @param {string} commit - Published fix
     * @returns {Promise<Entry>} Approved entry */
    const approveFix = async (parentId, commit) => {
      const fix = await queue.enqueue({ ...input, parentId }, actor);
      await finish('Done', {
        commit,
        mergeBranch: `vespiary/${fix.id}`,
        pushed: true,
      });
      const review = await queue.enqueue(
        { ...input, kind: 'review', parentId: fix.id },
        actor
      );
      await finish('APPROVED', { baseCommit: commit });
      return {
        id: fix.id,
        review: review.id,
        head: commit,
        reviewedAt: 1,
        priority: 0,
        depends: [],
        state: 'waiting',
      };
    };

    const lane = await readLane(ctx, p);
    const old = await approveFix(rerun.id, 'c'.repeat(40));
    old.series = rerun.id;
    const history = {
      ...old,
      id: rerun.id,
      state: 'superseded',
      supersededBy: old.id,
    };
    const next = await approveFix(old.id, 'd'.repeat(40));
    next.series = work.id;
    lane.entries.push(history, old, next);
    if (path === 'supersede') {
      const job = await jobs.get(next.id);
      await supersede(ctx, lane, job, next);
    } else {
      await prune(ctx, p, lane);
    }
    assert.deepEqual(lane.entries.filter(live), [next]);
    assert.equal(old.series, work.id);
    assert.equal(old.supersededBy, next.id);
    assert.equal(history.series, rerun.id);
    assert.equal(history.supersededBy, old.id);
  });
}

it('cancels the queued reviewer when the published head moves', async () => {
  await using t = await createTestServices();
  const { p, work } = await enrollment(t);
  const { reviews, jobs } = t.services;
  await reviews.tick();
  await reviews.observe(p.id, `vespiary/${work.id}`, 'c'.repeat(40));
  const review = await jobs.latestReview(work.id);
  assert.equal(review?.state, 'cancelled');
});

for (const stop of [false, true]) {
  it(`enrolls a review run again after cancellation (loop stopped ${stop})`, async () => {
    await using t = await createTestServices();
    const { ctx, p, work, head, actor, finish } = await enrollment(t);
    const { jobs, reviews, queue } = t.services;
    await reviews.tick();
    const review = await jobs.latestReview(work.id);
    assert.ok(review);
    await queue.cancel(review.id, actor);
    if (stop) {
      await reviews.stop(work.id);
      await t.services.projects.update(p.id, {
        providerOverrides: {
          mergeQueue: { enabled: true, queueReviewedWork: true },
        },
      });
    }
    t.clock.advance(1);
    const { job } = await runAgain(
      t.services,
      review.id,
      { actor },
      async input => {
        const copy = await queue.enqueue(input, actor);
        return { job: copy, approvalRef: null };
      }
    );
    await finish(`VERDICT: APPROVED ${head}`, { baseCommit: head });
    await reviews.tick();
    await discover(ctx);
    const lane = await readLane(ctx, p);
    assert.deepEqual(
      lane.entries.map(e => e.review),
      [job.id]
    );
  });
}

it('cancels only the review pinned to the job a published fix continues', async () => {
  await using t = await createTestServices();
  const { work, manual, finish, input, actor } = await enrollment(t, false);
  const { queue, jobs } = t.services;
  // Publish the fix while both reviews are still queued at priority 1.
  const fix = await queue.enqueue(
    { ...input, parentId: work.id, priority: 2 },
    actor
  );
  const old = await manual();
  const separate = await queue.enqueue({ ...input, kind: 'review' }, actor);
  const published = await finish('Done', {
    commit: 'd'.repeat(40),
    pushed: true,
    mergeBranch: `vespiary/${fix.id}-r1`,
  });
  assert.equal(published.id, fix.id);
  const cancelled = await jobs.get(old.id);
  const waiting = await jobs.get(separate.id);
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(waiting.state, 'queued');
});

it('distinguishes an unverified push source from an outdated loop approval', async () => {
  await using t = await createTestServices();
  const { ctx, p, work, head, finish } = await enrollment(t);
  const { jobs, reviews } = t.services;
  await reviews.tick();
  await finish(`VERDICT: APPROVED ${head}`, { baseCommit: head });
  await reviews.tick();
  const approved = await jobs.get(work.id);
  assert.equal(approved.metadata.pushed, true);
  await reviewed(ctx, p, approved);
  await assert.rejects(
    landingHead(
      { ...p, source: 'file:///another.git' },
      approved,
      jobs.latestRound
    ),
    /Cannot verify the remote/
  );
  await reviews.observe(p.id, String(approved.branch), 'c'.repeat(40));
  const moved = await jobs.get(work.id);
  await assert.rejects(reviewed(ctx, p, moved), /review loop is superseded/);
});
