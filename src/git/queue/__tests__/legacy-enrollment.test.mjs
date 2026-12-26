import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

import { tick } from '../processor.mjs';
import { readLane } from '../state.mjs';
import { enrollment } from './merge-helpers.mjs';

for (const scenario of [
  'approved',
  'resolved blocker',
  'unpinned',
  'missing checkout',
  'wrong checkout',
  'superseded',
  'contradictory',
]) {
  it(`recovers a legacy pending merge request only for its original approval: ${scenario}`, async () => {
    await using t = await createTestServices();
    const { ctx, p, work, head, manual, finish } = await enrollment(t, false);
    const { kv, eventsLog } = t.services;
    await manual();
    const review = await finish('APPROVED', { baseCommit: head });
    const key = `${review.finishedAt}-${review.id}`;
    const metadata = {
      mergeSource: review.metadata.mergeSource,
      reviewCommit: scenario === 'unpinned' ? undefined : head,
      baseCommit: scenario === 'missing checkout' ? undefined : head,
      reviewBlocked: false,
    };
    if (scenario === 'wrong checkout') {
      metadata.baseCommit = 'b'.repeat(40);
    }
    /** @type {Record<string, string>} */
    const summaries = {
      contradictory: 'APPROVED\nBlockers: 1, Minors: 0',
      'resolved blocker':
        'APPROVED\nThe 1 blocker from R00 is resolved by the new regression test.',
    };
    const summary = summaries[scenario] ?? 'APPROVED';
    await t.store.run(
      'UPDATE jobs SET metadata=?, result_summary=?, review_attempt=0 WHERE id=?',
      [JSON.stringify(metadata), summary, review.id]
    );
    await kv.set('merge.reviews', key, { project: p.id, id: work.id });
    if (scenario === 'superseded') {
      await manual();
      const newer = await finish('APPROVED', { baseCommit: head });
      await kv.delete('merge.reviews', `${newer.finishedAt}-${newer.id}`);
    }
    await tick(ctx);
    const lane = await readLane(ctx, p);
    const remaining = await kv.keys('merge.reviews');
    assert.deepEqual(remaining, []);
    if (['approved', 'resolved blocker', 'unpinned'].includes(scenario)) {
      assert.deepEqual(
        lane.entries.map(entry => [entry.id, entry.head, entry.review]),
        [[work.id, head, review.id]]
      );
    } else {
      assert.deepEqual(lane.entries, []);
      const alerts = await eventsLog.list({ types: ['alert'] });
      assert.ok(
        alerts.some(event => String(event.data.text).includes(review.id))
      );
    }
  });
}

for (const scenario of ['pending', 'wrong SHA', 'unfinished review']) {
  it(`rechecks legacy merge enrollment (${scenario})`, async () => {
    await using t = await createTestServices();
    const { ctx, p, work, head, manual, finish } = await enrollment(t, false);
    const queued = await manual();
    const wrongHead = scenario === 'wrong SHA';
    const baseCommit = wrongHead ? 'b'.repeat(40) : head;
    await t.store.run('UPDATE jobs SET metadata=? WHERE id=?', [
      '{}',
      queued.id,
    ]);
    const review = await finish('APPROVED', { baseCommit });
    const { kv } = t.services;
    const [key] = await kv.keys('merge.reviews');
    if (scenario !== 'unfinished review') {
      await kv.set('merge.reviews', key, { project: p.id, id: work.id });
      await t.store.run('UPDATE jobs SET metadata=? WHERE id=?', [
        JSON.stringify({
          baseCommit,
          mergeSource: review.metadata.mergeSource,
        }),
        review.id,
      ]);
    }
    await tick(ctx);
    const lane = await readLane(ctx, p);
    assert.deepEqual(
      lane.entries.map(entry => entry.review),
      wrongHead ? [] : [review.id]
    );
    const remaining = await kv.keys('merge.reviews');
    assert.deepEqual(remaining, []);
  });
}

for (const scenario of [
  'matching',
  'superseded',
  'wrong SHA',
  'wrong source',
]) {
  it(`validates the review on a legacy enrollment without a SHA (${scenario})`, async () => {
    await using t = await createTestServices();
    const { ctx, p, work, head, manual, finish } = await enrollment(t, false);
    const { kv } = t.services;
    const first = await manual();
    await t.store.run('UPDATE jobs SET metadata=? WHERE id=?', [
      '{}',
      first.id,
    ]);
    const finished = await finish('APPROVED', {
      baseCommit: scenario === 'wrong SHA' ? 'b'.repeat(40) : head,
      ...(scenario === 'wrong source' && { mergeSource: 'different remote' }),
    });
    assert.equal(finished.metadata.reviewCommit, undefined);
    if (scenario === 'superseded') {
      await manual();
      await finish('APPROVED', { baseCommit: head });
    }
    const keys = await kv.keys('merge.reviews');
    for (const key of keys) {
      await kv.delete('merge.reviews', key);
    }
    await kv.set('merge.reviews', first.id, {
      project: p.id,
      id: work.id,
      review: first.id,
    });
    await tick(ctx);
    const lane = await readLane(ctx, p);
    assert.deepEqual(
      lane.entries.map(entry => entry.review),
      scenario === 'matching' ? [first.id] : []
    );
    const remaining = await kv.keys('merge.reviews');
    assert.deepEqual(remaining, []);
  });
}
