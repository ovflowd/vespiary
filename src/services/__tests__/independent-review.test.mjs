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
