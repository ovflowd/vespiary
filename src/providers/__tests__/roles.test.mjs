import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { defaultSettings } from '#config/settings.mjs';

import { validateProviderRoles } from '../roles.mjs';

describe('settings validation', () => {
  it('rejects an orchestrator provider that cannot orchestrate', () => {
    const all = defaultSettings();
    all.orchestrator.provider = 'perplexity';
    all.orchestrator.model = 'sonar-pro';
    assert.match(
      validateProviderRoles('orchestrator', all) ?? '',
      /^orchestrator: /
    );
  });

  it('rejects disabling the provider the swarm uses', () => {
    const all = defaultSettings();
    all.providers.claude.enabled = false;
    assert.match(validateProviderRoles('providers', all) ?? '', /disabled/);
  });

  it('accepts the defaults', () => {
    const all = defaultSettings();
    for (const section of ['orchestrator', 'swarm', 'providers']) {
      assert.equal(validateProviderRoles(section, all), undefined);
    }
  });
});
