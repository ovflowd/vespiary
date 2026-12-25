import assert from 'node:assert/strict';
import { it } from 'node:test';

import { claudeDefaultEffort, effortLevels } from '../effort.mjs';
import {
  orchestratorLaunch,
  providerDefault,
  providerEffort,
} from '../provider-default.mjs';
import { providersSchema } from '../sections/agents.mjs';
import { defaultSettings, mergeSection } from '../settings.mjs';

it('knows the documented default level of named Claude models only', () => {
  assert.equal(claudeDefaultEffort('claude-opus-5-5'), 'medium');
  assert.equal(claudeDefaultEffort('claude-opus-5-6[1m]'), 'medium');
  assert.equal(claudeDefaultEffort('claude-haiku-5-5-20260801'), 'medium');
  assert.equal(claudeDefaultEffort('claude-opus-4-7'), 'xhigh');
  assert.equal(claudeDefaultEffort('claude-sonnet-5'), 'high');
  for (const unknown of ['opus', 'best', 'claude-opus-9', 'claude-haiku-4-5']) {
    assert.equal(claudeDefaultEffort(unknown), null, unknown);
  }
});

it('gives a default level only where the model offers it', () => {
  for (const name of ['claude-opus-5-5', 'claude-opus-4-6']) {
    const level = claudeDefaultEffort(name);
    assert.ok(effortLevels('claude', name).includes(String(level)), name);
  }
});

it('saves a level only for the providers that take one, of their levels', () => {
  const parsed = providersSchema.parse({
    claude: { defaultEffort: 'max' },
    codex: { defaultEffort: 'high' },
  });
  assert.equal(parsed.claude.defaultEffort, 'max');
  assert.equal(parsed.codex.defaultEffort, 'high');
  assert.equal(providersSchema.parse({}).claude.defaultEffort, null);
  assert.throws(() =>
    providersSchema.parse({ codex: { defaultEffort: 'xhigh' } })
  );
  assert.throws(() =>
    providersSchema.parse({ grok: { defaultEffort: 'high' } })
  );
});

it('reads a provider’s own model and level', () => {
  const { providers } = defaultSettings();
  assert.deepEqual(providerDefault(providers, 'claude'), {
    model: null,
    effort: null,
  });
  providers.claude.preferredModels = ['claude-opus-4-6', 'claude-sonnet-5'];
  providers.claude.defaultEffort = 'xhigh';
  providers.grok.model = 'grok-4';
  assert.equal(providerDefault(providers, 'claude').model, 'claude-opus-4-6');
  assert.equal(providerDefault(providers, 'grok').model, 'grok-4');
  assert.equal(providerEffort(providers, 'claude', 'claude-sonnet-5'), 'xhigh');
  assert.equal(providerEffort(providers, 'claude', 'claude-opus-4-6'), null);
});

it('launches an orchestrator with its own choice, else the provider’s', () => {
  const { providers, orchestrator } = defaultSettings();
  assert.equal(orchestratorLaunch(orchestrator, providers).model, null);
  providers.claude.preferredModels = ['claude-opus-5-5'];
  providers.claude.defaultEffort = 'high';
  const given = orchestratorLaunch(orchestrator, providers);
  assert.equal(given.model, 'claude-opus-5-5');
  assert.equal(given.effort, 'high');
  const own = orchestratorLaunch(
    { ...orchestrator, model: 'claude-sonnet-5', effort: 'low' },
    providers
  );
  assert.equal(own.model, 'claude-sonnet-5');
  assert.equal(own.effort, 'low');
});

it('keeps the existing local job default and retry order across an upgrade and later edits', () => {
  const providers = providersSchema.parse({
    ollama: { model: 'missing', preferredModels: ['chosen', 'retry'] },
    mlx: { model: 'unavailable' },
  });
  assert.equal(providers.ollama.model, 'chosen');
  assert.equal(providers.mlx.model, 'unavailable');
  const patch = mergeSection('providers', providers, {
    ollama: { model: 'new' },
  });
  const edited = providersSchema.parse(patch);
  assert.equal(edited.ollama.model, 'new');
  assert.equal(providerDefault(edited, 'ollama').model, 'new');
  assert.deepEqual(edited.ollama.preferredModels, ['new', 'retry']);
});
