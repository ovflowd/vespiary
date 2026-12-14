import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { defaultSettings } from '#config/settings.mjs';

import {
  buildOptions,
  LOGIN_ACCOUNT,
  noSecretIn,
  TOKEN,
} from '../../__tests__/fixtures/build-options.mjs';
import { roleProblem } from '../../roles.mjs';
import { opencodeConfig } from '../config.mjs';
import { opencodeCredentialEnv } from '../credentials.mjs';
import { createOpencodeAdapter } from '../index.mjs';

describe('opencode', () => {
  const adapter = createOpencodeAdapter();
  const settings = defaultSettings().providers.opencode;

  it('runs opencode run --format json with inline config (v2 mcp.servers shape)', () => {
    const run = adapter.buildExec(
      buildOptions({
        settings,
        model: 'anthropic/claude-sonnet-5',
        detected: { version: '2.5.1' },
      })
    );
    assert.deepEqual(run.args.slice(0, 3), ['run', '--format', 'json']);
    assert.ok(run.args.includes('--standalone'));
    assert.equal(
      run.args[run.args.indexOf('-m') + 1],
      'anthropic/claude-sonnet-5'
    );
    const config = JSON.parse(run.env.OPENCODE_CONFIG_CONTENT ?? '{}');
    assert.equal(config.mcp.servers.vespiary.type, 'remote');
    assert.equal(
      config.mcp.servers.vespiary.headers.Authorization,
      `Bearer ${TOKEN}`
    );
    noSecretIn(run.args);
  });

  it('writes the v1 config shape and no v2-only flags for opencode 1.x', () => {
    const run = adapter.buildExec(
      buildOptions({
        settings,
        model: 'openai/gpt-5.5',
        detected: { version: '1.14.0' },
      })
    );
    assert.ok(!run.args.includes('--standalone'));
    const config = JSON.parse(run.env.OPENCODE_CONFIG_CONTENT ?? '{}');
    assert.equal(config.mcp.vespiary.type, 'remote');
    assert.equal(config.mcp.vespiary.enabled, true);
  });

  it('runs the v2 orchestrator TUI standalone, so its own config, token and key apply', () => {
    const v2 = adapter.buildInteractive(
      buildOptions({
        settings,
        model: 'openai/gpt-5.5',
        detected: { version: '2.5.1' },
      })
    );
    assert.ok(v2.args.includes('--standalone'));
    assert.ok(v2.args.includes('--auto'));
    const v1 = adapter.buildInteractive(
      buildOptions({
        settings,
        model: 'openai/gpt-5.5',
        detected: { version: '1.14.0' },
      })
    );
    assert.ok(!v1.args.includes('--standalone'));
    assert.ok(!v1.args.includes('--auto'));
  });

  it('passes API keys in the variables models.dev names', () => {
    assert.deepEqual(
      opencodeCredentialEnv('api_key', 'k', null, 'togetherai/meta-llama'),
      { TOGETHER_API_KEY: 'k' }
    );
    assert.deepEqual(
      opencodeCredentialEnv('api_key', 'k', null, 'fireworks-ai/x'),
      { FIREWORKS_API_KEY: 'k' }
    );
  });

  it('refuses an API key run that would drop the key', () => {
    const apiKey = {
      id: 'acc_2',
      authKind: /** @type {const} */ ('api_key'),
      secret: 'sk-x',
      home: '/acc/acc_2',
    };
    assert.throws(
      () => adapter.buildExec(buildOptions({ settings, account: apiKey })),
      /provider\/model/
    );
    assert.throws(
      () =>
        adapter.buildExec(
          buildOptions({ settings, model: 'acme/model-1', account: apiKey })
        ),
      /no known API key variable/
    );
    const run = adapter.buildExec(
      buildOptions({
        settings,
        model: 'anthropic/claude-sonnet-5',
        account: apiKey,
      })
    );
    assert.equal(run.env.ANTHROPIC_API_KEY, 'sk-x');
    assert.ok(
      adapter.buildExec(buildOptions({ settings, account: LOGIN_ACCOUNT }))
        .command
    );
  });

  it('denies edits in v1 read-only runs', () => {
    const config = opencodeConfig({
      version: '1.2.0',
      model: 'openai/gpt-5.5',
      mcp: null,
      mode: 'ro',
    });
    assert.equal(/** @type {any} */ (config).permission.edit, 'deny');
  });

  it('refuses a model without a provider prefix', () => {
    const problem = roleProblem('opencode', {
      role: 'swarm',
      model: 'gpt-5.5',
      providers: defaultSettings().providers,
    });
    assert.match(problem ?? '', /provider\/model/);
  });
});
