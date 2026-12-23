import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { PROVIDER_IDS } from '#config/constants.mjs';
import { effortLevels } from '#config/effort.mjs';

import {
  display,
  inheritedEffort,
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
      name: 'Friendly model',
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
  assert.equal(known.chosen, true);
});
it('inherits the effort of a new job as the queue does', () => {
  const swarm = {
    provider: 'codex',
    effort: 'high',
    nodeModels: [{ nodeId: 'n1', provider: 'codex', effort: 'low' }],
  };
  assert.equal(inheritedEffort(swarm, {}, {}), undefined, 'n1 differs');
  assert.equal(inheritedEffort(swarm, {}, { nodeAffinity: 'n2' }), 'high');
  const alike = { ...swarm, nodeModels: [{ nodeId: 'n1', provider: 'codex' }] };
  assert.equal(inheritedEffort(alike, {}, {}), 'high');
  assert.equal(inheritedEffort(swarm, {}, { provider: 'claude' }), undefined);
  assert.equal(inheritedEffort(swarm, {}, { nodeAffinity: 'n1' }), 'low');
  const project = { codex: { effort: 'max' }, claude: 'opus' };
  assert.equal(inheritedEffort(swarm, project, { nodeAffinity: 'n1' }), 'max');
  assert.equal(
    inheritedEffort(swarm, project, { provider: 'claude' }),
    undefined
  );
  // A job with a model of its own is queued without an effort.
  assert.equal(inheritedEffort(swarm, project, { model: 'gpt-5' }), undefined);
});
it('resolves model, provider and supported fallback defaults', () => {
  const list = {
    efforts: ['low', 'medium', 'high'],
    models: [{ name: 'special', defaultEffort: 'high' }],
  };
  assert.equal(display(list, '', '').index, 1);
  assert.equal(
    display({ ...list, defaultEffort: 'low' }, 'special', '').index,
    2
  );
  assert.equal(display({ ...list, defaultEffort: 'low' }, '', '').index, 0);
  assert.equal(display({ ...list, efforts: ['high'] }, '', 'stale').index, 0);
  assert.equal(display(list, 'special', 'low').index, 0);
});
