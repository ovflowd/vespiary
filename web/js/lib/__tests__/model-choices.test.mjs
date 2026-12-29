import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { PROVIDER_IDS } from '#config/constants.mjs';
import { effortLevels } from '#config/effort.mjs';

import {
  display,
  modelChoice,
  modelEffort,
  modelGroups,
  prettyModelName,
} from '../model-choices.mjs';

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
          ...effortLevels(provider, id),
        ]);
      }
    });
  }
  it('respects explicit empty model capabilities and stale levels', () => {
    const models = [{ name: 'custom', label: 'Friendly model', efforts: [] }];
    assert.deepEqual(display({ models, efforts: ['high'] }, 'custom', 'high'), {
      index: 0,
      levels: [],
      disabled: {},
      defaultLevel: '',
      chosen: false,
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

it('formats known families and custom ids', () => {
  assert.equal(
    prettyModelName('claude', 'claude-sonnet-5-5'),
    'Claude Sonnet 5.5'
  );
  assert.equal(prettyModelName('codex', 'gpt-6.2-sol'), 'GPT-6.2 Sol');
  assert.equal(prettyModelName('ollama', 'qwen3:8b'), 'Qwen3 8B');
  assert.equal(prettyModelName('mlx', 'custom-model'), 'Custom Model');
});
it('names the default only when something says which level it is', () => {
  const list = { efforts: ['low', 'medium', 'high'], models: [] };
  const unknown = display(list, '', '');
  assert.equal(unknown.defaultLevel, '');
  assert.equal(unknown.chosen, false);
  assert.equal(display(list, '', 'low').chosen, true);
  const known = display({ ...list, defaultEffort: 'high' }, '', '');
  assert.equal(known.defaultLevel, 'high');
  assert.equal(known.index, 2);
  assert.equal(known.chosen, false, 'a default is not a chosen level');
});
it('puts the level of the settings before the one the CLI picks', () => {
  const list = {
    efforts: ['low', 'medium', 'high'],
    models: [{ name: 'special', defaultEffort: 'high' }],
  };
  assert.equal(display(list, '', '').index, 1);
  assert.equal(display(list, 'special', '').defaultLevel, 'high');
  assert.equal(display(list, '', '', 'special').defaultLevel, 'high');
  assert.equal(display(list, '', '', 'special-20260101').defaultLevel, 'high');
  assert.equal(display(list, '', '', 'other').defaultLevel, '');
  assert.equal(display(list, '', '', 'special[1m]').defaultLevel, 'high');
  assert.equal(
    display({ ...list, defaultEffort: 'low' }, 'special', '').index,
    0
  );
  assert.equal(display({ ...list, defaultEffort: 'low' }, '', '').index, 0);
  assert.equal(display({ ...list, efforts: ['high'] }, '', 'stale').index, 0);
  assert.equal(display(list, 'special', 'low').index, 0);
});

it('groups aliases before search, keeping the saved id and distinct windows', () => {
  const name = 'claude-sonnet-4-6';
  const base = { name, label: 'Claude Sonnet 4.6', context: 200000 };
  const list = {
    provider: 'claude',
    efforts: [],
    preferredModels: ['sonnet', 'haiku'],
    models: [
      { ...base, name: 'sonnet', resolvedModel: name },
      { ...base, name: 'sonnet[1m]', resolvedModel: name, context: 1000000 },
      base,
      { name: 'haiku' },
    ],
  };
  assert.deepEqual(
    modelGroups(list, '', '')[0].models.map(m => m.name),
    [name, 'sonnet[1m]']
  );
  const rows = modelGroups(list, 'sonnet', '4.6')[0].models;
  assert.deepEqual(
    rows.map(m => m.name),
    ['sonnet', 'sonnet[1m]']
  );
  assert.deepEqual(
    rows.map(m => m.context),
    [200000, 1000000]
  );
  assert.equal(modelGroups(list, 'haiku', 'haiku').length, 0);
});

it('collapses native 1M variants and preserves provider namespaces', () => {
  const base = { name: 'claude-opus-5', context: 1000000 };
  const list = {
    provider: 'claude',
    efforts: [],
    models: [base, { ...base, name: 'opus[1m]', resolvedModel: base.name }],
  };
  assert.equal(modelGroups(list, '', '')[0].models.length, 1);
  assert.equal(modelGroups(list, 'opus[1m]', '')[0].models[0].name, 'opus[1m]');
  const names = ['a/model-1', 'b/model-1'];
  const other = {
    provider: 'opencode',
    efforts: [],
    models: names.map(name => ({ name, label: 'Model 1' })),
  };
  assert.deepEqual(
    modelGroups(other, '', '')[0].models.map(m => m.name),
    names
  );
});

it('caps unlisted extended Claude selections and defaults at the configured window', () => {
  const name = 'claude-sonnet-4-6';
  const id = `${name}[1m]`;
  const list = {
    provider: 'claude',
    efforts: [],
    extendedContext: 200000,
    models: [
      { name: 'sonnet', resolvedModel: name, context: 200000 },
      { name: 'sonnet[1m]', resolvedModel: name, context: 200000 },
    ],
  };
  const rows = modelGroups(list, id, '')[0].models;
  assert.deepEqual(
    rows.map(row => [row.name, row.context]),
    [[id, 200000]]
  );
  assert.equal(modelChoice(list, 'private[1m]').context, 200000);
  assert.equal(
    modelChoice({ ...list, extendedContext: undefined }, id).context,
    1000000
  );
});
