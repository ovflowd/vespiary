import assert from 'node:assert/strict';
import { mkdir, writeFile, mkdtempDisposable } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

import { defaultSettings } from '#config/settings.mjs';
import { runCommand } from '#core/process.mjs';

import {
  catalogue,
  configuredCatalogue,
  modelDefaults,
  discoverModels,
} from '../catalogue.mjs';
import { getProvider } from '../registry.mjs';
import { buildOptions } from './fixtures/build-options.mjs';

it('merges configured, built-in and reported models by id', () => {
  const rows = catalogue(
    'codex',
    ['gpt-5.5'],
    [
      { id: 'custom', display_name: 'New model', context_window: 128000 },
      { id: 'gpt-5.5', available: false },
    ]
  );
  assert.equal(rows.filter(row => row.name === 'gpt-5.5').length, 1);
  assert.ok(rows[0].disabledReason);
  assert.equal(rows.at(-1)?.label, 'New model');
  assert.equal(rows.at(-1)?.context, 128000);
  assert.ok(rows.some(row => row.name === 'gpt-5.4' && !row.disabledReason));
});

for (const provider of /** @type {const} */ (['claude', 'codex'])) {
  it(`passes effort to the ${provider} CLI`, async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'effort-'));
    const adapter = getProvider(provider);
    const run = adapter.buildExec(
      buildOptions({
        settings: defaultSettings().providers[provider],
        effort: 'high',
        resultFile: join(dir.path, 'result.md'),
      })
    );
    const cli = join(
      import.meta.dirname,
      '../../__tests__/fixtures/fake-agent.mjs'
    );
    const result = await runCommand(process.execPath, [cli, ...run.args], {
      env: {},
      timeoutMs: 10000,
    });
    assert.equal(result.code, 0, result.stderr);
    const { argv } = JSON.parse(result.stdout.split('\n')[0]);
    const pair =
      provider === 'claude'
        ? ['--effort', 'high']
        : ['-c', 'model_reasoning_effort="high"'];
    const index = argv.indexOf(pair[1]);
    assert.deepEqual(argv.slice(index - 1, index + 1), pair);
  });
}

it('tells the level a model runs at when nothing sets one, where known', () => {
  const claude = catalogue('claude', [], []);
  /**
   * @param {string} name
   * @returns {string | undefined}
   */
  const level = name => claude.find(row => row.name === name)?.defaultEffort;
  assert.equal(level('claude-opus-5-5'), 'medium');
  assert.equal(level('opus'), undefined);
  assert.equal(level('claude-haiku-4-5'), undefined);

  const codex = catalogue(
    'codex',
    [],
    [
      { id: 'agreed', default_effort: 'high' },
      { id: 'agreed', default_effort: 'high' },
      { id: 'split', default_effort: 'low' },
      { id: 'split', default_effort: 'high' },
      { id: 'silent' },
    ]
  );
  /**
   * @param {string} name
   * @returns {string | undefined}
   */
  const reported = name => codex.find(row => row.name === name)?.defaultEffort;
  assert.equal(reported('agreed'), 'high');
  assert.equal(reported('split'), undefined);
  assert.equal(reported('silent'), undefined);
});

it('drops the CLI’s level where the settings give one to every run', () => {
  const listing = { models: [], complete: false };
  /**
   * @param {string[]} extraArgs
   * @param {Record<string, string>} [env]
   * @returns {string | undefined}
   */
  const level = (extraArgs, env = {}) =>
    configuredCatalogue('claude', { extraArgs, env }, [], listing).find(
      row => row.name === 'claude-opus-5-5'
    )?.defaultEffort;
  assert.equal(level([]), 'medium');
  assert.equal(level(['--effort', 'high']), undefined);
  assert.equal(level(['--effort=high']), undefined);
  assert.equal(level([], { CLAUDE_CODE_EFFORT_LEVEL: 'low' }), undefined);
});

it('limits effort to levels supported by the model', () => {
  const models = catalogue('claude', [], []);
  assert.deepEqual(
    models.find(item => item.name === 'claude-haiku-4-5')?.efforts,
    []
  );
  assert.deepEqual(
    models.find(item => item.name === 'claude-sonnet-4-6')?.efforts,
    ['low', 'medium', 'high', 'max']
  );
});

it('caches the CLI report until refresh', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'models-'));
  const home = join(dir.path, 'accounts', 'acc_1');
  await mkdir(home, { recursive: true });
  const file = join(home, 'models_cache.json');
  const ctx = /** @type {any} */ ({
    paths: { home: dir.path },
    services: {
      accounts: {
        list: async () => [
          { id: 'acc_1', provider: 'codex', authKind: 'cli_login', secret: {} },
        ],
      },
    },
  });
  await writeFile(file, JSON.stringify({ models: [{ slug: 'new-model' }] }));
  const first = await discoverModels(ctx, 'codex', false);
  assert.equal(first.models[0].id, 'new-model');
  assert.equal(first.models[0].default_effort, undefined);
  await writeFile(
    file,
    JSON.stringify({
      models: [{ slug: 'another', default_reasoning_level: 'high' }],
    })
  );
  const cached = await discoverModels(ctx, 'codex', false);
  assert.deepEqual(cached, first);
  const updated = await discoverModels(ctx, 'codex', true);
  assert.equal(updated.models[0].id, 'another');
  assert.equal(updated.models[0].default_effort, 'high');
});

it('tells a picker when a provider’s settings set the level by themselves', async () => {
  const ctx = { services: { usage: { defaultRuns: async () => [] } } };
  /**
   * @param {Record<string,string>} env - Provider environment
   * @returns {Promise<boolean>}
   */
  const told = async env => {
    const all = {
      providers: { claude: { extraArgs: [], env } },
      swarm: { provider: 'codex' },
    };
    const found = await modelDefaults(
      /** @type {any} */ (ctx),
      /** @type {any} */ (all),
      'claude'
    );
    return found.effortOverride;
  };
  const unset = await told({});
  assert.equal(unset, false);
  const set = await told({ CLAUDE_CODE_EFFORT_LEVEL: 'low' });
  assert.equal(set, true);
});

const mark = (
  /** @type {({id: string, default_effort: string} | {id: string, default_effort: null})[]} */ reports
) =>
  catalogue('claude', [], reports).find(row => row.name === 'sonnet')
    ?.defaultEffort;

it('only marks a Claude alias default when every account reports the same level', () => {
  const alias = { id: 'sonnet', default_effort: 'medium' };
  assert.equal(mark([alias, alias]), 'medium');
  assert.equal(mark([alias, { ...alias, default_effort: 'high' }]), undefined);
  assert.equal(mark([alias, { ...alias, default_effort: null }]), undefined);
});

it('names Claude aliases only on agreement and keeps explicit extended context', () => {
  const sonnet = { id: 'sonnet', resolvedModel: 'claude-sonnet-4-6' };
  const rows = catalogue(
    'claude',
    [],
    [sonnet, sonnet, { ...sonnet, id: 'sonnet[1m]' }]
  );
  const plain = rows.find(row => row.name === 'sonnet');
  assert.equal(plain?.label, 'Claude Sonnet 4.6');
  assert.equal(plain?.context, 200000);
  assert.equal(rows.find(row => row.name === 'sonnet[1m]')?.context, 1000000);
  for (const resolvedModel of [undefined, 'claude-sonnet-5']) {
    const split = catalogue(
      'claude',
      [],
      [sonnet, { ...sonnet, resolvedModel }]
    );
    assert.equal(
      split.find(row => row.name === 'sonnet')?.resolvedModel,
      undefined
    );
  }
});

it('uses reported context before published capacity and respects disabled long context', () => {
  assert.equal(catalogue('codex', ['gpt-6.3-astra'], [])[0].context, 1050000);
  assert.equal(
    catalogue(
      'codex',
      ['gpt-6.3-astra'],
      [{ id: 'gpt-6.3-astra', context_window: 270000 }]
    )[0].context,
    270000
  );
  assert.equal(
    catalogue('opencode', ['openai/gpt-5.3-codex'], [])[0].context,
    400000
  );
  assert.equal(
    catalogue('opencode', ['other/gpt-5.3-codex'], [])[0].context,
    null
  );
  assert.equal(catalogue('grok', ['grok-4.3'], [])[0].context, 1000000);
  const rows = configuredCatalogue(
    'claude',
    { extraArgs: [], env: { CLAUDE_CODE_DISABLE_1M_CONTEXT: '1' } },
    ['claude-haiku-5-5'],
    { models: [], complete: false }
  );
  assert.equal(rows[0].context, 200000);
});

it('resolves family and CLI defaults for a pinned login but leaves split accounts open', async () => {
  await using dir = await mkdtempDisposable(
    join(tmpdir(), 'claude-catalogue-')
  );
  const command = join(dir.path, 'fake-claude');
  await writeFile(
    command,
    `#!${process.execPath}
const resolvedModel=process.env.CLAUDE_CONFIG_DIR.endsWith('acc_first')?'claude-sonnet-5':'claude-opus-5';
const models=['default','sonnet'].map(value=>({value,resolvedModel}));
console.log(JSON.stringify({type:'control_response',response:{subtype:'success',request_id:'models',response:{models}}}));
`,
    { mode: 0o700 }
  );
  const ctx = /** @type {any} */ ({
    paths: { home: dir.path },
    services: {
      settings: {
        getAll: async () => ({ providers: { claude: { command, env: {} } } }),
      },
      accounts: {
        list: async () =>
          ['acc_first', 'acc_second'].map(id => ({
            id,
            provider: 'claude',
            authKind: 'cli_login',
            secret: {},
          })),
        credential: async () => null,
      },
    },
  });
  const pinned = await discoverModels(ctx, 'claude', false, 'acc_first');
  assert.equal(pinned.cliModel, 'claude-sonnet-5');
  assert.equal(
    pinned.models.find(m => m.id === 'sonnet')?.resolvedModel,
    'claude-sonnet-5'
  );
  const automatic = await discoverModels(ctx, 'claude', false);
  assert.equal(automatic.cliModel, undefined);
  assert.equal(
    catalogue('claude', [], automatic.models).find(m => m.name === 'sonnet')
      ?.resolvedModel,
    undefined
  );
});
