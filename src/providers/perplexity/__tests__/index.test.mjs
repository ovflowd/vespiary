import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { defaultSettings } from '#config/settings.mjs';

import { buildOptions } from '../../__tests__/fixtures/build-options.mjs';
import { roleProblem, validateProviderRoles } from '../../roles.mjs';
import { createPerplexityAdapter } from '../index.mjs';
import { perplexityModel } from '../models.mjs';

describe('perplexity', () => {
  it('maps Sonar models to the research provider and qualified models to the Agent API', () => {
    assert.equal(perplexityModel('sonar-pro'), 'perplexity/sonar-pro');
    assert.equal(
      perplexityModel('anthropic/claude-sonnet-5'),
      'perplexity-agent/anthropic/claude-sonnet-5'
    );
    assert.equal(
      perplexityModel('perplexity-agent/openai/gpt-5.5'),
      'perplexity-agent/openai/gpt-5.5'
    );
    assert.equal(
      perplexityModel('perplexity/sonar-pro'),
      'perplexity/sonar-pro'
    );
  });

  it("sends Perplexity's own Agent API models to the Agent API", () => {
    assert.equal(
      perplexityModel('perplexity/kimi-k3'),
      'perplexity-agent/perplexity/kimi-k3'
    );
    const providers = defaultSettings().providers;
    providers.perplexity.enabled = true;
    assert.equal(
      roleProblem('perplexity', {
        role: 'swarm',
        model: 'perplexity/kimi-k3',
        jobMode: 'rw',
        providers,
      }),
      null
    );
  });

  it("lets the orchestrator's own Agent API model decide, over the provider's Sonar default", () => {
    const providers = defaultSettings().providers;
    providers.perplexity.enabled = true;
    const query = {
      role: /** @type {const} */ ('orchestrator'),
      mode: /** @type {const} */ ('headless'),
      providers,
    };
    assert.equal(
      roleProblem('perplexity', {
        ...query,
        model: 'anthropic/claude-sonnet-5',
      }),
      null
    );
    assert.match(
      roleProblem('perplexity', { ...query, model: null }) ?? '',
      /cannot call tools/
    );
    const all = defaultSettings();
    all.providers.perplexity.enabled = true;
    all.orchestrator.provider = 'perplexity';
    all.orchestrator.model = 'anthropic/claude-sonnet-5';
    all.orchestrator.mode = 'headless';
    assert.equal(validateProviderRoles('orchestrator', all), undefined);
  });

  it('refuses roles a tool-less Sonar model cannot do', () => {
    const providers = defaultSettings().providers;
    providers.perplexity.enabled = true;
    assert.ok(
      roleProblem('perplexity', {
        role: 'orchestrator',
        model: 'sonar-pro',
        providers,
      })
    );
    assert.ok(
      roleProblem('perplexity', {
        role: 'review',
        model: 'sonar-pro',
        providers,
      })
    );
    assert.ok(
      roleProblem('perplexity', {
        role: 'swarm',
        model: 'sonar-pro',
        jobMode: 'rw',
        providers,
      })
    );
    assert.equal(
      roleProblem('perplexity', {
        role: 'swarm',
        model: 'sonar-pro',
        jobMode: 'ro',
        providers,
      }),
      null
    );
    assert.equal(
      roleProblem('perplexity', {
        role: 'swarm',
        model: 'openai/gpt-5.5',
        jobMode: 'rw',
        providers,
      }),
      null
    );
  });

  it('runs through OpenCode with the perplexity parser', () => {
    const run = createPerplexityAdapter().buildExec(
      buildOptions({
        settings: defaultSettings().providers.perplexity,
        mode: 'ro',
        detected: { version: '2.5.1' },
      })
    );
    assert.equal(run.command, 'opencode');
    assert.equal(run.args[run.args.indexOf('-m') + 1], 'perplexity/sonar-pro');
    assert.equal(run.parser, 'perplexity');
  });
});
