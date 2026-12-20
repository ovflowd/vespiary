import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { PROVIDER_IDS } from '#config/constants.mjs';
import { effortLevels } from '#config/effort.mjs';

import { display, modelEffort, modelGroups } from '../model-choices.mjs';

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

describe('switching models', () => {
  const list = {
    provider: 'claude',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    models: [
      { name: 'one', label: 'New model', efforts: ['low', 'medium'] },
      { name: 'two', efforts: [] },
      { name: 'three' },
      { name: 'four' },
      { name: 'five' },
      { name: 'six', description: 'For writing' },
    ],
    preferredModels: ['six', 'private'],
  };
  it('keeps catalogue groups through filtering and deduplicates saved IDs', () => {
    const groups = modelGroups(list, 'private', '');
    assert.deepEqual(
      groups.map(group => group.models.map(m => m.name)),
      [
        ['one', 'two', 'three', 'four', 'five'],
        ['six', 'private'],
      ]
    );
    assert.equal(modelGroups(list, '', '  WRITING ')[0].label, 'Older');
    assert.equal(modelGroups(list, '', 'New')[0].label, 'Latest');
    assert.deepEqual(modelGroups(list, '', 'unknown'), []);
  });
  it('retains compatible effort and clamps downward or to default', () => {
    assert.equal(modelEffort(list, 'one', 'low'), 'low');
    assert.equal(modelEffort(list, 'one', 'max'), 'medium');
    assert.equal(modelEffort(list, 'two', 'high'), '');
    assert.equal(modelEffort(list, 'three', ''), '');
    assert.equal(modelEffort(list, 'opus-4-6', 'xhigh'), 'high');
  });
});
