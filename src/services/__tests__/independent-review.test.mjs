import assert from 'node:assert/strict';
import { it } from 'node:test';

import { enrollment } from '#git/queue/__tests__/merge-helpers.mjs';
import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

for (const [asker, tokenId, independent] of /** @type {const} */ ([
  ['a person', undefined, true],
  ["a person's program", 'tok_program', false],
])) {
  it(`${independent ? 'counts' : 'does not count'} a review ${asker} asked for as independent`, async () => {
    await using t = await createTestServices();
    const { queue, jobs } = t.services;
    const { input, work, head, finish } = await enrollment(t, false);
    const review = await queue.enqueue(
      { ...input, kind: 'review', parentId: work.id },
      { by: 'person:p_reviewer', tokenId }
    );
    await finish('APPROVED', { baseCommit: head });

    const counts = await jobs.independentReview({
      id: work.id,
      head,
      review: review.id,
    });
    assert.equal(counts, independent);
  });
}

for (const driver of DRIVERS) {
  for (const [edit, patch, independent] of /** @type {const} */ ([
    ['names the same target', { provider: 'codex' }, true],
    ['moves it to another model', { model: 'gpt-mini' }, false],
    ['moves it to another provider', { provider: 'claude' }, false],
    ['lowers its effort', { effort: 'low' }, false],
  ])) {
    it(`${independent ? 'counts' : 'does not count'} a review after an edit that ${edit} (${driver})`, async () => {
      await using t = await createTestServices({ driver });
      const { queue, jobs } = t.services;
      const { input, work, head, finish } = await enrollment(t, false);
      const review = await queue.enqueue(
        { ...input, kind: 'review', parentId: work.id },
        { by: 'person:p_reviewer' }
      );
      assert.equal(review.provider, 'codex');
      await queue.setModel(review.id, patch, {
        by: 'token:author',
        partial: true,
      });
      await finish('APPROVED', { baseCommit: head });

      const counts = await jobs.independentReview({
        id: work.id,
        head,
        review: review.id,
      });
      assert.equal(counts, independent);
      const again = await queue.rerunInput(review.id);
      assert.equal(again.metadata?.retargeted === true, !independent);
    });
  }
}

for (const driver of DRIVERS) {
  for (const [asker, choice, byHand] of /** @type {const} */ ([
    ['a person', { model: 'gpt-mini' }, true],
    ['a person', { effort: 'low' }, true],
    ['a person', { provider: 'claude' }, true],
    ['the merge queue', { model: 'gpt-mini' }, false],
  ])) {
    const [field] = Object.keys(choice);
    it(`${byHand ? 'marks' : 'does not mark'} a review ${asker} queues naming its ${field} (${driver})`, async () => {
      await using t = await createTestServices({ driver });
      const { queue, jobs } = t.services;
      const { input, work, head, finish } = await enrollment(t, false);
      const review = await queue.enqueue(
        { ...input, ...choice, kind: 'review', parentId: work.id },
        { by: byHand ? 'person:p_author' : 'merge-queue' }
      );
      assert.equal(review.metadata.retargeted === true, byHand);
      await finish('APPROVED', { baseCommit: head });
      if (byHand) {
        const counts = await jobs.independentReview({
          id: work.id,
          head,
          review: review.id,
        });
        assert.equal(counts, false);
      }
    });
  }

  it(`does not count a review somebody moved to a node (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { queue, jobs, nodes } = t.services;
    await nodes.register({
      id: 'sat',
      name: 'build-1',
      role: 'satellite',
      version: '1',
    });
    const { input, work, head, finish } = await enrollment(t, false);
    const review = await queue.enqueue(
      { ...input, kind: 'review', parentId: work.id },
      { by: 'person:p_reviewer' }
    );
    const moved = await queue.setNode(review.id, 'sat', { by: 'person:p_op' });
    assert.equal(moved.metadata.retargeted, true);
    await queue.setNode(review.id, null, { by: 'person:p_op' });
    await finish('APPROVED', { baseCommit: head });

    const counts = await jobs.independentReview({
      id: work.id,
      head,
      review: review.id,
    });
    assert.equal(counts, false);
  });
}
