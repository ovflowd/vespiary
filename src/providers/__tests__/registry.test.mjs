import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { defaultSettings } from '#config/settings.mjs';

import { getProvider, listProviders } from '../registry.mjs';
import {
  buildOptions,
  orchestratorOptions,
} from './fixtures/build-options.mjs';

describe('provider registry', () => {
  it('lists every adapter in a stable order', () => {
    assert.deepEqual(
      listProviders().map(adapter => adapter.id),
      [
        'claude',
        'codex',
        'opencode',
        'grok',
        'copilot',
        'perplexity',
        'ollama',
        'mlx',
      ]
    );
  });

  it('rejects unknown providers', () => {
    assert.throws(() => getProvider('gemini'), { code: 'E_NOT_FOUND' });
  });

  it('keeps Perplexity opt-in and uses only its API key', () => {
    const adapter = getProvider('perplexity');
    assert.equal(defaultSettings().providers.perplexity.enabled, false);
    assert.equal(adapter.login, null);
    assert.deepEqual(adapter.loginFiles, []);
    assert.deepEqual(adapter.credentialEnvFor('api_key', 'test-key', null), {
      PERPLEXITY_API_KEY: 'test-key',
    });
    assert.deepEqual(adapter.credentialEnvFor('cli_login', null, '/v'), {});
  });

  it("advertises the gate hook only where a job's invocation carries the gate", () => {
    const gateCommand = ['/opt/vespiary-gate-hook', 'gate'];
    for (const adapter of listProviders()) {
      const settings =
        defaultSettings().providers[/** @type {'claude'} */ (adapter.id)];
      const run = adapter.buildExec(
        buildOptions({
          settings,
          gateCommand,
          detected: { installed: true, version: '2.5.1' },
        })
      );
      const wired = JSON.stringify(run).includes('vespiary-gate-hook');
      assert.equal(
        adapter.capabilities.hooks,
        wired,
        `${adapter.id}: hooks ${adapter.capabilities.hooks}`
      );
    }
  });

  it('builds a headless orchestrator turn from what the orchestrator passes, for every headless provider', () => {
    for (const adapter of listProviders()) {
      if (!adapter.capabilities.headless || !adapter.buildHeadlessTurn) {
        continue;
      }
      const run = adapter.buildHeadlessTurn(orchestratorOptions(adapter.id));
      assert.ok(run.command, adapter.id);
    }
  });
});
