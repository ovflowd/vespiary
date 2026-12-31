import assert from 'node:assert/strict';
import { it } from 'node:test';

import { mergeQueueSchema, resolveQueue } from '../sections/merge-queue.mjs';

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
it('leaves the checks of jobs out until somebody sets them', () => {
  // An older node that shares the store refuses a setting it does not know.
  assert.equal(Object.hasOwn(mergeQueueSchema.parse({}), 'jobChecks'), false);
  const jobChecks = [['npm', 'run', 'test:changed']];
  assert.deepEqual(mergeQueueSchema.parse({ jobChecks }).jobChecks, jobChecks);
  for (const unset of [null, []]) {
    const saved = JSON.stringify(mergeQueueSchema.parse({ jobChecks: unset }));
    assert.equal(saved.includes('jobChecks'), false);
  }
});
it('leaves the local repair model out until somebody chooses one', () => {
  for (const localRepairModel of [undefined, null, '']) {
    const saved = JSON.stringify(mergeQueueSchema.parse({ localRepairModel }));
    assert.equal(saved.includes('localRepairModel'), false);
  }
  const shared = mergeQueueSchema.parse({ localRepairModel: 'mlx:some/model' });
  assert.equal(shared.localRepairModel, 'mlx:some/model');
  const off = { mergeQueue: { localRepairModel: '' } };
  assert.equal(resolveQueue(shared, off).localRepairModel, '');
});
it('rejects invalid refs, commands, durations and retry limits', () => {
  for (const patch of [
    { baseBranches: ['../a'] },
    { baseBranches: ['-flag'] },
    { checks: [[]] },
    { checks: [['']] },
    { jobChecks: 'npm test' },
    { jobChecks: [[]] },
    { jobChecks: [['']] },
    { jobChecks: [['bad\0arg']] },
    { jobChecks: Array.from({ length: 65 }, () => ['npm', 'test']) },
    { approvalHours: 169 },
    { requiredChecks: [' '] },
    { requiredChecks: ['build\ntest'] },
    { requiredChecks: 'build' },
    { maxRetries: -1 },
    { maxRepairAttempts: 13 },
    { localRepairModel: 'claude:sonnet' },
    { localRepairModel: 'ollama' },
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

it('resolves project overrides over the defaults, the newer policy last', () => {
  const lint = [['npm', 'run', 'lint']];
  const test = [['npm', 'test']];
  const defaults = mergeQueueSchema.parse({ checks: lint, maxRetries: 5 });
  for (const [overrides, expected] of /** @type {const} */ ([
    [{}, {}],
    [{ land: { checks: test } }, { checks: test, queueReviewedWork: true }],
    [{ land: { queueReviewedWork: false } }, {}],
    [{ mergeQueue: { checks: test } }, { checks: test }],
    [
      {
        land: { checks: lint, mergeMethod: 'rebase' },
        mergeQueue: { checks: test },
      },
      { checks: test, mergeMethod: 'rebase', queueReviewedWork: true },
    ],
    [{ mergeQueue: { checks: [] } }, { checks: [] }],
    [
      { land: { checks: test }, mergeQueue: { checks: [] } },
      { checks: [], queueReviewedWork: true },
    ],
  ])) {
    assert.deepEqual(resolveQueue(defaults, overrides), {
      ...defaults,
      ...expected,
    });
  }
  assert.throws(() => resolveQueue(defaults, { mergeQueue: { typo: true } }));
});

it('inherits a first fix model and lets a project choose its author', () => {
  const firstFixModel = 'codex:other';
  const defaults = mergeQueueSchema.parse({ firstFixModel });
  assert.equal(mergeQueueSchema.parse({}).firstFixModel, undefined);
  // An older node that shares the store accepts the settings again.
  const cleared = JSON.stringify(mergeQueueSchema.parse({ firstFixModel: '' }));
  assert.equal(cleared.includes('firstFixModel'), false);
  assert.equal(resolveQueue(defaults, {}).firstFixModel, firstFixModel);
  assert.equal(
    resolveQueue(defaults, { mergeQueue: { firstFixModel: '' } }).firstFixModel,
    ''
  );
  for (const bad of ['unknown:other', 'codex:', 'claude:two words']) {
    assert.equal(
      mergeQueueSchema.safeParse({ firstFixModel: bad }).success,
      false
    );
  }
});
