import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { accountProviderId } from '#config/fields.mjs';
import { defaultSettings } from '#config/settings.mjs';

import { buildOptions } from '../../__tests__/fixtures/build-options.mjs';
import { adapterRoleProblem, roleProblem } from '../../roles.mjs';
import { createMlxAdapter, createOllamaAdapter } from '../index.mjs';
import { localModelName } from '../models.mjs';
import { parseLocalLine } from '../parser.mjs';
import { LOCAL_RUNTIMES } from '../runtimes.mjs';

/** @import { DetectResult } from '../../types.d.ts' */

const NODE = process.execPath;

/**
 * A fetch that answers the given paths with JSON and refuses the rest, like a
 * runtime's server.
 *
 * @param {Record<string, unknown>} routes - Path → body
 * @returns {typeof fetch} The fake fetch
 */
const fakeServer = routes =>
  /** @type {typeof fetch} */ (
    async input => {
      const path = new URL(String(input)).pathname;
      if (!(path in routes)) {
        return new Response('not found', { status: 404 });
      }

      return Response.json(routes[path]);
    }
  );

/** @type {typeof fetch} */
const refused = async () => {
  throw new TypeError('fetch failed: ECONNREFUSED');
};

const OLLAMA = {
  '/api/tags': {
    models: [
      {
        name: 'qwen3-coder:30b',
        size: 18_600_000_000,
        details: { parameter_size: '30.5B', quantization_level: 'Q4_K_M' },
      },
      { name: 'gpt-oss:20b' },
    ],
  },
  '/api/version': { version: '0.13.5' },
};

/**
 * Settings of a provider with overrides, and OpenCode pointed at Node, which
 * answers `--version` like a CLI does.
 *
 * @param {'ollama' | 'mlx'} id - The provider
 * @param {Record<string, unknown>} [overrides] - Fields to replace
 * @returns {{ settings: any, allProviders: any }} The detect options
 */
const detectOptions = (id, overrides = {}) => {
  const providers = defaultSettings().providers;

  return {
    settings: { ...providers[id], command: NODE, ...overrides },
    allProviders: { ...providers, opencode: { command: NODE } },
  };
};

describe('local model providers', () => {
  it('detects a running Ollama with its models and the configured one', async () => {
    const adapter = createOllamaAdapter({ fetch: fakeServer(OLLAMA) });
    const detected = await adapter.detect(
      detectOptions('ollama', { model: 'qwen3-coder:30b' })
    );

    assert.equal(detected.installed, true);
    assert.equal(detected.version, process.versions.node);
    assert.equal(detected.authenticated, undefined);
    assert.equal(detected.local?.running, true);
    assert.equal(detected.local?.version, '0.13.5');
    assert.equal(detected.local?.modelPulled, true);
    assert.deepEqual(detected.local?.models[0], {
      toolProblem:
        'tool probe returned HTTP 404. Check the model and /v1/chat/completions',
      name: 'qwen3-coder:30b',
      size: 18_600_000_000,
      detail: '30.5B Q4_K_M',
    });
    assert.match(detected.detail ?? '', /2 models/);
  });

  it('says when the configured model is not pulled', async () => {
    const adapter = createOllamaAdapter({ fetch: fakeServer(OLLAMA) });
    const detected = await adapter.detect(
      detectOptions('ollama', { model: 'llama9:1t' })
    );

    assert.equal(detected.local?.modelPulled, false);
    assert.match(detected.detail ?? '', /configured model is missing/);
  });

  it('reports a server that is down, and a runtime that is missing', async () => {
    const down = await createOllamaAdapter({ fetch: refused }).detect(
      detectOptions('ollama')
    );
    assert.equal(down.installed, true);
    assert.equal(down.local?.running, false);
    assert.match(
      down.detail ?? '',
      /not running at http:\/\/127\.0\.0\.1:11434/
    );

    const missing = await createOllamaAdapter({ fetch: refused }).detect(
      detectOptions('ollama', { command: '/nonexistent/ollama' })
    );
    assert.equal(missing.installed, false);
    assert.match(missing.detail ?? '', /vespiary install runtime ollama/);
  });

  it('needs OpenCode to run a local model', async () => {
    const options = detectOptions('ollama');
    const detected = await createOllamaAdapter({
      fetch: fakeServer(OLLAMA),
    }).detect({
      ...options,
      allProviders: {
        ...options.allProviders,
        opencode: { command: '/no/oc' },
      },
    });

    assert.equal(detected.installed, false);
    assert.equal(detected.local?.running, true);
    assert.match(detected.detail ?? '', /vespiary install agents opencode/);
  });

  it('treats a server that answers junk as down', async () => {
    const detected = await createOllamaAdapter({
      fetch: fakeServer({ '/api/tags': { models: 'nope' } }),
    }).detect(detectOptions('ollama'));

    assert.equal(detected.local?.running, false);
  });

  it('lists MLX models from the OpenAI model list on Apple silicon', async () => {
    const adapter = createMlxAdapter({
      platform: 'darwin',
      arch: 'arm64',
      fetch: fakeServer({
        '/v1/models': { data: [{ id: 'mlx-community/Qwen3-4bit' }] },
      }),
    });
    const detected = await adapter.detect(detectOptions('mlx'));

    assert.equal(detected.installed, true);
    assert.deepEqual(detected.local?.models, [
      { name: 'mlx-community/Qwen3-4bit' },
    ]);
    assert.equal(detected.local?.version, undefined);
  });

  it('refuses MLX anywhere but Apple silicon', async () => {
    const adapter = createMlxAdapter({
      platform: 'linux',
      arch: 'x64',
      fetch: refused,
    });
    const detected = await adapter.detect(detectOptions('mlx'));

    assert.equal(detected.installed, false);
    assert.equal(detected.local?.supported, false);
    assert.match(detected.detail ?? '', /darwin-arm64, not linux-x64/);
    assert.equal(adapter.capabilitiesFor({}, detected).swarm, false);
    const providers = defaultSettings().providers;
    assert.match(
      roleProblem(
        'mlx',
        { role: 'swarm', model: 'm', jobMode: 'rw', providers },
        detected
      ) ?? '',
      /runs only on darwin-arm64/
    );
  });

  it('refuses a role without a model, and takes one per role or setting', () => {
    const providers = defaultSettings().providers;
    const query = {
      role: /** @type {const} */ ('swarm'),
      jobMode: /** @type {const} */ ('rw'),
    };
    assert.match(
      roleProblem('ollama', { ...query, model: null, providers }) ?? '',
      /needs a model: set providers\.ollama\.model or use ollama:<model>/
    );
    assert.equal(
      roleProblem('ollama', { ...query, model: 'qwen3-coder:30b', providers }),
      null
    );
    const appleSilicon = createMlxAdapter({
      platform: 'darwin',
      arch: 'arm64',
    });
    assert.equal(
      adapterRoleProblem(appleSilicon, {
        role: 'orchestrator',
        mode: 'tmux',
        model: null,
        providers: { ...providers, mlx: { ...providers.mlx, model: 'm' } },
      }),
      null
    );
  });

  it('refuses MLX as the orchestrator off Apple silicon, before detection', () => {
    const providers = defaultSettings().providers;
    const linux = createMlxAdapter({ platform: 'linux', arch: 'x64' });
    const orchestrator = {
      role: /** @type {const} */ ('orchestrator'),
      mode: /** @type {const} */ ('tmux'),
      model: 'm',
      providers,
    };
    assert.match(
      adapterRoleProblem(linux, orchestrator) ?? '',
      /runs only on darwin-arm64, not linux-x64, where the orchestrator runs/
    );
    // Swarm jobs may run on a Mac satellite, so only detection refuses them.
    assert.equal(
      adapterRoleProblem(linux, {
        role: 'swarm',
        jobMode: 'rw',
        model: 'm',
        providers,
      }),
      null
    );
    const ollama = createOllamaAdapter({ platform: 'win32', arch: 'x64' });
    assert.equal(adapterRoleProblem(ollama, orchestrator), null);
  });

  it("uses OpenCode 2's own Ollama provider, with a different origin when set", () => {
    const adapter = createOllamaAdapter();
    const settings = defaultSettings().providers.ollama;
    /** @type {DetectResult} */
    const detected = { installed: true, version: '2.6.1' };
    const run = adapter.buildExec(
      buildOptions({ settings, model: 'qwen3-coder:30b', detected })
    );

    assert.equal(run.command, 'opencode');
    assert.equal(run.parser, 'ollama');
    assert.deepEqual(run.args.slice(0, 7), [
      'run',
      '--format',
      'json',
      '--standalone',
      '--auto',
      '-m',
      'ollama/qwen3-coder:30b',
    ]);
    const config = JSON.parse(run.env.OPENCODE_CONFIG_CONTENT ?? '{}');
    assert.equal(config.model, 'ollama/qwen3-coder:30b');
    assert.equal(config.providers, undefined);
    assert.ok(config.mcp.servers.vespiary);

    const remote = adapter.buildExec(
      buildOptions({
        settings: { ...settings, url: 'http://10.0.0.5:11434' },
        model: 'ollama/qwen3-coder:30b',
        detected,
      })
    );
    const remoteConfig = JSON.parse(remote.env.OPENCODE_CONFIG_CONTENT ?? '{}');
    assert.equal(remoteConfig.model, 'ollama/qwen3-coder:30b');
    assert.deepEqual(remoteConfig.providers, {
      ollama: { settings: { baseURL: 'http://10.0.0.5:11434' } },
    });
  });

  it('gives OpenCode 2 MLX, and OpenCode 1 both runtimes, as OpenAI-compatible providers', () => {
    const providers = defaultSettings().providers;
    const mlx = createMlxAdapter().buildHeadlessTurn?.(
      buildOptions({
        settings: { ...providers.mlx, model: 'mlx-community/Qwen3-4bit' },
        detected: { installed: true, version: '2.6.1' },
        sessionId: 'ses_1',
      })
    );
    const mlxConfig = JSON.parse(mlx?.env.OPENCODE_CONFIG_CONTENT ?? '{}');
    assert.equal(mlxConfig.model, 'mlx/mlx-community/Qwen3-4bit');
    assert.deepEqual(mlxConfig.providers.mlx, {
      name: 'MLX (local)',
      package: '@ai-sdk/openai-compatible',
      settings: { baseURL: 'http://127.0.0.1:8080/v1' },
      models: {
        'mlx-community/Qwen3-4bit': {
          name: 'mlx-community/Qwen3-4bit',
          limit: { context: 32768, output: 4096 },
        },
      },
    });
    assert.ok(mlx?.args.includes('ses_1'));

    const v1 = createOllamaAdapter().buildInteractive(
      buildOptions({
        settings: providers.ollama,
        model: 'gpt-oss:20b',
        detected: { installed: true, version: '1.19.6' },
        initialPrompt: 'hi',
      })
    );
    const v1Config = JSON.parse(v1.env.OPENCODE_CONFIG_CONTENT ?? '{}');
    assert.deepEqual(v1Config.provider.ollama, {
      npm: '@ai-sdk/openai-compatible',
      name: 'Ollama (local)',
      options: { baseURL: 'http://127.0.0.1:11434/v1' },
      models: {
        'gpt-oss:20b': {
          name: 'gpt-oss:20b',
          limit: { context: 32768, output: 4096 },
        },
      },
    });
    assert.equal(v1.stdin, 'ignore');
  });

  it('counts the tokens of a local run and costs it nothing', () => {
    const event = parseLocalLine(
      JSON.stringify({
        type: 'step_finish',
        part: { id: 'm1', tokens: { input: 100, output: 20 }, cost: 0.5 },
      })
    );

    assert.equal(event?.usage?.entries[0]?.costUsd, 0);
    assert.equal(event?.usage?.entries[0]?.inputTokens, 100);
    assert.deepEqual(parseLocalLine('{"type":"text","part":{"text":"x"}}'), {
      type: 'text',
      text: 'x',
    });
    assert.equal(parseLocalLine('banner'), null);
  });

  it('takes no credentials and no accounts', () => {
    const adapter = createOllamaAdapter();

    assert.deepEqual(adapter.credentialEnv, []);
    assert.deepEqual(adapter.credentialEnvFor('api_key', 'k', null), {});
    assert.equal(adapter.login, null);
    assert.equal(accountProviderId.safeParse('ollama').success, false);
    assert.equal(accountProviderId.safeParse('mlx').success, false);
    assert.equal(accountProviderId.safeParse('codex').success, true);
  });

  it('strips the OpenCode prefix from a model name', () => {
    assert.equal(
      localModelName(LOCAL_RUNTIMES.ollama, 'ollama/qwen3-coder:30b'),
      'qwen3-coder:30b'
    );
    assert.equal(localModelName(LOCAL_RUNTIMES.mlx, null), null);
  });
});
