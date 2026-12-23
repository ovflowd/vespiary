import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { defaultSettings } from '#config/settings.mjs';

import { validateProviderRoles } from '../roles.mjs';

describe('settings validation', () => {
  it('rejects an orchestrator provider that cannot orchestrate', () => {
    const all = defaultSettings();
    all.providers.perplexity.enabled = true;
    all.orchestrator.provider = 'perplexity';
    all.orchestrator.model = 'sonar-pro';
    assert.match(
      validateProviderRoles('orchestrator', all) ?? '',
      /^orchestrator: .*cannot call tools/
    );
  });

  it('rejects an extra orchestrator whose provider cannot orchestrate', () => {
    const all = defaultSettings();
    all.providers.perplexity.enabled = true;
    all.orchestrator.instances = [
      {
        id: 'night',
        provider: 'perplexity',
        model: 'sonar-pro',
        account: null,
        mode: 'tmux',
        enabled: true,
      },
    ];
    assert.match(
      validateProviderRoles('orchestrator', all) ?? '',
      /^orchestrator\.instances\[night\]: .*cannot call tools/
    );
    all.orchestrator.instances[0] = {
      ...all.orchestrator.instances[0],
      enabled: false,
    };
    assert.equal(validateProviderRoles('orchestrator', all), undefined);
  });

  it('rejects disabling the provider an extra orchestrator uses', () => {
    const all = defaultSettings();
    all.swarm.provider = 'codex';
    all.orchestrator.instances = [
      {
        id: 'night',
        provider: 'codex',
        model: null,
        account: null,
        mode: 'tmux',
        enabled: true,
      },
    ];
    assert.equal(validateProviderRoles('providers', all), undefined);
    all.providers.codex.enabled = false;
    assert.match(
      validateProviderRoles('providers', all) ?? '',
      /orchestrator\.instances\[night\]: .*disabled/
    );
  });

  it('rejects disabling the provider the swarm uses', () => {
    const all = defaultSettings();
    all.providers.claude.enabled = false;
    assert.match(validateProviderRoles('providers', all) ?? '', /disabled/);
  });

  it('allows swarm controls and unrelated preferences with a legacy role problem', () => {
    const previous = defaultSettings();
    previous.swarm.provider = 'claude';
    previous.providers.claude.enabled = false;
    const all = structuredClone(previous);
    all.swarm.maxConcurrentJobs = 0;
    all.providers.codex.preferredModels = ['gpt-4.1'];
    assert.equal(validateProviderRoles('swarm', all, previous), undefined);
    assert.equal(validateProviderRoles('providers', all, previous), undefined);

    all.swarm.provider = 'codex';
    all.providers.codex.enabled = false;
    assert.match(
      validateProviderRoles('providers', all, previous) ?? '',
      /Codex.*disabled/
    );
  });

  it('accepts the defaults', () => {
    const all = defaultSettings();
    for (const section of ['orchestrator', 'swarm', 'providers']) {
      assert.equal(validateProviderRoles(section, all), undefined);
    }
  });
});
