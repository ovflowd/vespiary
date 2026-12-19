import assert from 'node:assert/strict';
import { mkdir, writeFile, mkdtempDisposable } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

import { defaultSettings } from '#config/settings.mjs';
import { runCommand } from '#core/process.mjs';

import { catalogue, discoverModels } from '../catalogue.mjs';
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
  const pending = new Set(['acc_1']);
  const ctx = /** @type {any} */ ({
    paths: { home: dir.path },
    services: {
      terms: { providerReviews: async () => ({ pending }) },
      accounts: {
        list: async () => [
          { id: 'acc_1', provider: 'codex', authKind: 'cli_login', secret: {} },
        ],
      },
    },
  });
  await writeFile(file, JSON.stringify({ models: [{ slug: 'new-model' }] }));
  const waiting = await discoverModels(ctx, 'codex', false);
  assert.deepEqual(waiting.models, []);
  pending.clear();
  const first = await discoverModels(ctx, 'codex', false);
  assert.equal(first.models[0].id, 'new-model');
  await writeFile(file, JSON.stringify({ models: [{ slug: 'another' }] }));
  const cached = await discoverModels(ctx, 'codex', false);
  assert.deepEqual(cached, first);
  const updated = await discoverModels(ctx, 'codex', true);
  assert.equal(updated.models[0].id, 'another');
});
