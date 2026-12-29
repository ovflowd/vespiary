import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  fitOn,
  installedContexts,
  readCatalogue,
  searchCatalogue,
} from '../catalogue.mjs';
import { createModelManager } from '../manager.mjs';
import { hardwareOf } from '../model-routes.mjs';
import { MODEL_OP_RESULTS } from '../protocol.mjs';
import {
  modelManagerOf,
  nodeModelOps,
  registerModelManager,
} from '../registry.mjs';

/** @import { NodeInfo } from '#services/types.d.ts' */

const GB = 2 ** 30;

/**
 * A node as the store has it, with host stats.
 *
 * @param {Partial<NodeInfo>} fields - What differs
 * @returns {NodeInfo} The node
 */
const node = fields =>
  /** @type {NodeInfo} */ ({
    id: 'n1',
    name: 'gpu-box',
    platform: 'linux',
    stats: {},
    ...fields,
  });

/**
 * A manager whose settings and clock are fixed.
 *
 * @param {Partial<Parameters<typeof createModelManager>[0]>} deps - What
 * differs
 * @returns {ReturnType<typeof createModelManager>} The manager
 */
const manager = deps =>
  createModelManager({
    providers: async () => ({}),
    clock: { now: () => 1000 },
    platform: 'linux',
    arch: 'x64',
    ...deps,
  });

describe('model catalogue', () => {
  it('ships a valid catalogue of popular models for both runtimes', async () => {
    const catalogue = await readCatalogue();
    const runtimes = new Set(catalogue.models.map(model => model.runtime));

    assert.ok(catalogue.models.length >= 30);
    assert.deepEqual([...runtimes].toSorted(), ['mlx', 'ollama']);
    assert.ok(
      catalogue.models.every(model =>
        model.variants.every(variant => variant.sizeBytes > 0)
      )
    );
  });

  it('weighs a model against a GPU, unified memory and a CPU', () => {
    const gpu = {
      ramBytes: 64 * GB,
      gpus: [{ model: 'x', vramBytes: 16 * GB }],
      unified: false,
    };

    assert.equal(fitOn(10 * GB, { name: 'a', hardware: gpu }).level, 'gpu');
    assert.equal(fitOn(30 * GB, { name: 'a', hardware: gpu }).level, 'partial');
    assert.equal(fitOn(80 * GB, { name: 'a', hardware: gpu }).level, 'none');

    const mac = { ramBytes: 32 * GB, gpus: [], unified: true };

    assert.equal(fitOn(20 * GB, { name: 'mac', hardware: mac }).level, 'gpu');
    assert.match(
      fitOn(20 * GB, { name: 'mac', hardware: mac }).text,
      /32 GB unified memory/
    );
    assert.equal(fitOn(25 * GB, { name: 'mac', hardware: mac }).level, 'none');

    const cpu = { ramBytes: 32 * GB, gpus: [], unified: false };

    assert.equal(fitOn(8 * GB, { name: 'c', hardware: cpu }).level, 'cpu');
    assert.equal(fitOn(8 * GB, { name: 'c', hardware: null }).level, 'unknown');
  });

  it('reads the hardware a node reported and fits MLX only on Apple silicon', async () => {
    const linux = hardwareOf(
      node({
        stats: {
          memory: { total: 32 * GB },
          arch: 'x64',
          dataDisk: { size: 2048, used: 768 },
          gpus: [{ model: 'RTX', vramBytes: 24 * GB }, { model: 'bad' }],
        },
      })
    );
    const mac = hardwareOf(
      node({
        id: 'n2',
        name: 'mac',
        platform: 'darwin',
        stats: { memory: { total: 64 * GB }, arch: 'arm64' },
      })
    );

    assert.equal(linux.freeDiskBytes, 1280);
    assert.equal(mac.freeDiskBytes, null);
    assert.equal(linux.platformArch, 'linux-x64');
    assert.deepEqual(linux.hardware?.gpus, [
      { model: 'RTX', vramBytes: 24 * GB },
    ]);
    assert.equal(mac.hardware?.unified, true);
    assert.equal(hardwareOf(node({})).hardware, null);

    const found = await searchCatalogue({
      runtime: 'mlx',
      nodes: [
        { id: 'n1', name: 'gpu-box', ...linux },
        { id: 'n2', name: 'mac', ...mac },
      ],
    });
    const fits = found.models[0].variants[0].fits ?? [];

    assert.deepEqual(
      fits.map(fit => fit.node),
      ['mac']
    );
  });
});

describe('model manager', () => {
  it('downloads an MLX model with mlx_lm.generate beside the server', async () => {
    /** @type {string[][]} */
    const calls = [];
    /** @type {string[]} */
    const changed = [];
    const models = manager({
      platform: 'darwin',
      arch: 'arm64',
      providers: async () => ({
        mlx: { command: '/opt/mlx/bin/mlx_lm.server' },
      }),
      run: async (command, args) => {
        calls.push([command, ...args]);

        return { code: 0, stdout: '', stderr: '' };
      },
      onChange: runtime => changed.push(runtime),
    });

    const started = await models.pull({
      runtime: 'mlx',
      model: 'mlx-community/Qwen3-8B-4bit',
    });

    assert.equal(started.state, 'running');

    await new Promise(resolve => setImmediate(resolve));
    const { pulls } = await models.list();

    assert.equal(pulls[0].state, 'done');
    assert.deepEqual(calls[0].slice(0, 3), [
      '/opt/mlx/bin/mlx_lm.generate',
      '--model',
      'mlx-community/Qwen3-8B-4bit',
    ]);
    assert.deepEqual(changed, ['mlx']);
  });

  it('records why an MLX download failed', async () => {
    const models = manager({
      platform: 'darwin',
      arch: 'arm64',
      run: async () => ({ code: 1, stdout: '', stderr: 'repo not found' }),
    });

    await models.pull({ runtime: 'mlx', model: 'mlx-community/Nope' });
    await new Promise(resolve => setImmediate(resolve));
    const { pulls } = await models.list();

    assert.equal(pulls[0].state, 'failed');
    assert.match(String(pulls[0].error), /repo not found/);
  });

  it('keeps a failed pull short enough for the primary to accept', async () => {
    const progress = 'Fetching 9 files: 40%|████      | 4/9\r'.repeat(500);
    const models = manager({
      platform: 'darwin',
      arch: 'arm64',
      fetch: async () => {
        throw new TypeError('fetch failed');
      },
      run: async () => ({
        code: 1,
        stdout: '',
        stderr: `${progress}\nOSError: no space left on device`,
      }),
    });

    await models.pull({ runtime: 'mlx', model: 'mlx-community/Big' });
    await new Promise(resolve => setImmediate(resolve));
    const listed = await models.list();
    const checked = MODEL_OP_RESULTS['models.list'].parse(listed);

    assert.match(String(checked.pulls[0].error), /no space left on device$/);
  });

  it('refuses MLX off Apple silicon and too many pulls at once', async () => {
    const hanging = manager({
      fetch: () => new Promise(() => {}),
    });

    await assert.rejects(
      hanging.pull({ runtime: 'mlx', model: 'mlx-community/Qwen3-8B-4bit' }),
      { code: 'E_INVALID' }
    );

    const first = await hanging.pull({ runtime: 'ollama', model: 'a:1b' });
    const again = await hanging.pull({ runtime: 'ollama', model: 'a:1b' });

    assert.equal(again.startedAt, first.startedAt);

    await hanging.pull({ runtime: 'ollama', model: 'b:1b' });
    await assert.rejects(hanging.pull({ runtime: 'ollama', model: 'c:1b' }), {
      code: 'E_CONFLICT',
    });

    hanging.stop();
  });

  it('blocks redirects on runtime reads, pulls and deletes and scrubs failures', async () => {
    /** @type {Array<RequestRedirect | undefined>} */
    const redirects = [];
    const models = manager({
      platform: 'darwin',
      arch: 'arm64',
      fetch: async (_url, init) => {
        redirects.push(init?.redirect);
        return new Response('Bearer hidden123', { status: 500 });
      },
    });
    const input = { runtime: /** @type {const} */ ('ollama'), model: 'a:1b' };
    await models.pull(input);
    await new Promise(resolve => setImmediate(resolve));
    const listed = await models.list();
    await assert.rejects(
      models.remove(input),
      error => !String(error).includes('hidden123')
    );
    assert.doesNotMatch(JSON.stringify(listed), /hidden123/);
    assert.deepEqual(redirects, ['error', 'error', 'error', 'error']);
  });

  it('says a runtime is down instead of failing the list', async () => {
    const models = manager({
      fetch: async () => {
        throw new TypeError('fetch failed: ECONNREFUSED');
      },
    });
    const { runtimes } = await models.list();
    const ollama = runtimes.find(entry => entry.runtime === 'ollama');
    const mlx = runtimes.find(entry => entry.runtime === 'mlx');

    assert.equal(ollama?.running, false);
    assert.match(String(ollama?.error), /ECONNREFUSED/);
    assert.equal(mlx?.supported, false);
  });

  it('answers the primary over the tunnel through the registered manager', async () => {
    const ctx = /** @type {any} */ ({ config: {} });

    assert.throws(() => modelManagerOf(ctx), { code: 'E_UNAVAILABLE' });

    const models = manager({
      fetch: async () => Response.json({ models: [] }),
    });

    registerModelManager(ctx, models);
    const ops = nodeModelOps(ctx);
    const listed = /** @type {any} */ (await ops['models.list']({}));

    assert.equal(listed.runtimes[0].running, true);
  });
});

it('matches published local windows only by exact runtime and variant', async () => {
  const windows = await installedContexts();
  assert.equal(windows.get('ollama/qwen3-coder:30b'), '256K');
  assert.equal(windows.get('mlx/qwen3-coder:30b'), undefined);
  assert.equal(windows.get('ollama/qwen3-coder:latest'), undefined);
});
