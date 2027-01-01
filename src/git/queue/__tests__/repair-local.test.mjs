import assert from 'node:assert/strict';
import { it } from 'node:test';

import { resolveQueue } from '#config/sections/merge-queue.mjs';
import { createTestServices } from '#test/services.mjs';

import { fingerprint, targets, writers } from '../repair-policy.mjs';

/** @import {Job} from '#services/types.d.ts' */

it('uses a local model for conflicts only when one is chosen', async () => {
  await using t = await createTestServices();
  const { settings } = t.services;
  await settings.update('providers', {
    ollama: { enabled: true, model: 'qwen3' },
  });
  const all = await settings.getAll();
  const ctx = /** @type {Parameters<typeof targets>[0]} */ (
    /** @type {unknown} */ (t)
  );
  const source = /** @type {Job} */ ({ provider: 'codex', model: null });
  /** @param {object} [mergeQueue] - What the project sets
   * @returns {ReturnType<typeof targets>} Who repairs */
  const repairers = (mergeQueue = {}) =>
    targets(ctx, resolveQueue(all.mergeQueue, { mergeQueue }), source);

  const off = await repairers();
  assert.equal(
    off.models.some(model => model.startsWith('ollama')),
    false
  );
  const empty = await repairers({ localRepairModel: '' });
  assert.deepEqual(empty, off);
  const chosen = await repairers({
    localRepairModel: 'ollama:small',
    repairModels: ['claude:sonnet', 'codex'],
  });
  assert.deepEqual(chosen.models, ['ollama:small', 'claude:sonnet', 'codex']);
  const policy = resolveQueue(all.mergeQueue, {});
  assert.notEqual(
    fingerprint({ ...policy, localRepairModel: 'ollama:small' }, all),
    fingerprint(policy, all)
  );
  // Its answers could not be confirmed, so nothing is asked of it under review.
  const repair = {
    policy: '',
    stage: '',
    report: { files: [], intent: '', hunks: [] },
    attempts: [],
    models: chosen.models,
  };
  assert.deepEqual(writers(repair), ['claude:sonnet', 'codex']);
});
