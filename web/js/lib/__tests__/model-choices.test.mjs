import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { PROVIDER_IDS } from '#config/constants.mjs';
import { effortLevels } from '#config/effort.mjs';

import { display } from '../model-choices.mjs';

describe('model and effort choices', () => {
  for (const provider of PROVIDER_IDS) {
    it(`matches ${provider} validation for unlisted ids`, () => {
      const list = {
        provider,
        models: [],
        efforts: [...effortLevels(provider)],
      };
      for (const id of [
        '',
        'private',
        'gpt-4.1',
        'claude-3',
        'claude-haiku-4',
        'opus-4-5',
        'sonnet-4-6',
        'sonnet-4-5',
      ]) {
        assert.deepEqual(display(list, id, '').levels, [
          '',
          ...effortLevels(provider, id),
        ]);
      }
    });
  }
  it('respects explicit empty model capabilities and stale levels', () => {
    const models = [{ name: 'custom', label: 'Friendly model', efforts: [] }];
    assert.deepEqual(display({ models, efforts: ['high'] }, 'custom', 'high'), {
      name: 'Friendly model',
      index: 0,
      levels: [''],
    });
  });
});
