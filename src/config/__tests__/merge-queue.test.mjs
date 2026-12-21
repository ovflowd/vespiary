import assert from 'node:assert/strict';
import { it } from 'node:test';

import { mergeQueueSchema } from '../sections/merge-queue.mjs';

it('defaults to manual enrollment and serial checks with explicit owner approval', () => {
  const settings = mergeQueueSchema.parse(undefined);
  assert.equal(settings.staleDays, 30);
  assert.equal(settings.queueReviewedWork, false);
  assert.equal(settings.approvalMode, 'per-entry');
  assert.equal(settings.speculativeGroupSize, 1);
  assert.deepEqual(
    mergeQueueSchema.parse({
      checks: [['npm', 'test']],
      baseBranches: ['main', 'release/1.x'],
    }).checks,
    [['npm', 'test']]
  );
});
it('rejects invalid refs, commands, durations and retry limits', () => {
  for (const patch of [
    { baseBranches: ['../a'] },
    { baseBranches: ['-flag'] },
    { checks: [[]] },
    { checks: [['']] },
    { approvalHours: 169 },
    { maxRetries: -1 },
    { staleDays: 0 },
    { speculativeGroupSize: 0 },
    { speculativeGroupSize: 2 },
    { mergeMethod: 'force' },
    { enabled: 'true' },
    { unexpected: true },
  ]) {
    assert.equal(mergeQueueSchema.safeParse(patch).success, false);
  }
});
