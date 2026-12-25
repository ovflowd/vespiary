import assert from 'node:assert/strict';
import { afterEach, it, mock } from 'node:test';

import { api } from '../api.mjs';
import {
  clearable,
  clearProviderDefault,
  savedDefault,
  saveProviderDefault,
} from '../provider-default.mjs';
import { providerModelsVersion } from '../provider-models.mjs';
import { patchSection } from '../settings.mjs';

afterEach(() => mock.restoreAll());

/**
 * @param {Record<string, unknown>} value - The providers section
 * @returns {unknown[][]} What was patched
 */
const settings = value => {
  /** @type {unknown[][]} */
  const patched = [];
  mock.method(api, 'get', async () => ({ value, version: 4 }));
  mock.method(
    api,
    'patch',
    /** @type {typeof api.patch} */ (
      async (path, body, options) => {
        patched.push([path, body, options?.headers]);
        return { value, version: 5 };
      }
    )
  );
  return patched;
};

it('reads what a provider has saved', () => {
  const none = { efforts: [], models: [] };
  assert.deepEqual(savedDefault(none), { model: '', effort: '' });
  assert.equal(clearable('claude', none), false);
  const own = { ...none, defaults: { model: 'grok-4' } };
  assert.equal(savedDefault(own).model, 'grok-4');
  assert.equal(clearable('grok', own), true);
  // A Perplexity model is what it runs, not a default to take back.
  assert.equal(clearable('perplexity', own), false);
  const set = { ...none, defaults: { effort: 'high' } };
  assert.equal(clearable('claude', set), true);
});

it('saves the chosen model first and only what was chosen', async () => {
  const patched = settings({ claude: { preferredModels: ['a', 'b'] } });
  const before = providerModelsVersion.value;
  await saveProviderDefault('claude', { model: 'b', effort: '' });
  await saveProviderDefault('claude', { model: '', effort: 'high' });
  assert.deepEqual(patched, [
    [
      '/settings/providers',
      { claude: { preferredModels: ['b', 'a'] } },
      { 'if-match': '"4"' },
    ],
    [
      '/settings/providers',
      { claude: { defaultEffort: 'high' } },
      { 'if-match': '"4"' },
    ],
  ]);
  assert.equal(providerModelsVersion.value, before + 2);
});

it('asks for the models again after a change to the providers', async () => {
  settings({});
  const before = providerModelsVersion.value;
  await patchSection('swarm', {}, 4);
  assert.equal(providerModelsVersion.value, before);
  await patchSection('providers', {}, 4);
  assert.equal(providerModelsVersion.value, before + 1);
});

it('takes back what each provider can leave to its CLI', async () => {
  const patched = settings({});
  for (const provider of ['claude', 'grok', 'ollama']) {
    await clearProviderDefault(provider);
  }
  assert.deepEqual(
    patched.map(([, body]) => body),
    [
      { claude: { preferredModels: [], defaultEffort: null } },
      { grok: { preferredModels: [], model: null } },
      { ollama: { preferredModels: [], model: null } },
    ]
  );
});

it('saves a local default ahead of the swarm model, as for other providers', async () => {
  const patched = settings({});
  for (const provider of ['ollama', 'mlx']) {
    await saveProviderDefault(provider, { model: 'qwen', effort: '' });
  }
  assert.deepEqual(
    patched.map(([, body]) => body),
    [
      { ollama: { preferredModels: ['qwen'] } },
      { mlx: { preferredModels: ['qwen'] } },
    ]
  );
});
