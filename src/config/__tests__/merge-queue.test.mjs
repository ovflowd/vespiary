import assert from 'node:assert/strict';
import { it } from 'node:test';

import { mergeQueueSchema } from '../sections/merge-queue.mjs';

it('defaults to manual enrollment and parallel preparation with explicit owner approval', () => {
  const settings = mergeQueueSchema.parse(undefined);
  assert.equal(settings.preparationConcurrency, 2);
  assert.equal(settings.staleDays, 30);
  assert.equal(settings.failedRetentionHours, 72);
  assert.equal(settings.historyDays, 30);
  const off = mergeQueueSchema.parse({ failedRetentionHours: 0 });
  assert.equal(off.failedRetentionHours, 0);
  assert.equal(settings.queueReviewedWork, false);
  assert.equal(settings.approvalMode, 'per-entry');
  assert.equal(settings.speculativeGroupSize, 1);
  assert.equal(settings.batchSize, 1);
  assert.equal(settings.batchWaitSeconds, 60);
  assert.equal(settings.gateRepairAttempts, 0);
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
    { maxRepairAttempts: 13 },
    { repairModels: ['unknown:model'] },
    { regenerate: [{ paths: ['../escape'], command: ['build'] }] },
    { regenerate: [{ paths: ['output'], command: [] }] },

    { staleDays: 0 },
    { failedRetentionHours: -1 },
    { failedRetentionHours: 1.5 },
    { historyDays: 0 },
    { preparationConcurrency: 0 },
    { preparationConcurrency: 17 },
    { speculativeGroupSize: 0 },
    { batchSize: 0 },
    { batchSize: 17 },
    { batchWaitSeconds: -1 },
    { gateRepairAttempts: 6 },
    { speculativeGroupSize: 2 },
    { mergeMethod: 'force' },
    { enabled: 'true' },
    { unexpected: true },
  ]) {
    assert.equal(mergeQueueSchema.safeParse(patch).success, false);
  }
});
