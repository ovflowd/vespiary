import assert from 'node:assert/strict';
import { it } from 'node:test';

import { enrollment } from '#git/queue/__tests__/merge-helpers.mjs';
import { createTestServices } from '#test/services.mjs';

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
