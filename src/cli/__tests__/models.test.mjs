import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { createProvidersModule } from '#providers/index.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { acknowledge } from '#test/terms.mjs';
import { waitUntil } from '#test/wait.mjs';

import { followPull } from '../commands/models.mjs';
import { cli } from './fixtures/cli.mjs';

/** @import { IncomingMessage, Server, ServerResponse } from 'node:http' */
/** @import { AddressInfo } from 'node:net' */
/** @import { TestDaemon } from '#test/types.d.ts' */

/** @type {TestDaemon} */
let d;
/** @type {Server} */
let ollama;
/** @type {string} */
let nodeId;

/**
 * The models the fake Ollama has, by name.
 *
 * @type {Map<string, Record<string, unknown>>}
 */
const installed = new Map([
  [
    'qwen3:8b',
    {
      name: 'qwen3:8b',
      size: 5_200_000_000,
      modified_at: '2026-12-01T10:00:00Z',
      details: { parameter_size: '8.2B', quantization_level: 'Q4_K_M' },
    },
  ],
]);

/**
 * Reads a request's JSON body.
 *
 * @param {IncomingMessage} request - The request
 * @returns {Promise<any>} The body
 */
const bodyOf = async request => {
  const chunks = [];

  for await (const chunk of request) {
    chunks.push(chunk);
  }

  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
};

/**
 * Streams a pull the way Ollama does: a line per step, the layer's bytes
 * growing, then `success`. `broken` models fail with an error line.
 *
 * @param {string} model - The model
 * @param {ServerResponse} response - The response
 * @returns {Promise<void>}
 */
const streamPull = async (model, response) => {
  response.setHeader('content-type', 'application/x-ndjson');

  if (model.startsWith('broken')) {
    response.end(`${JSON.stringify({ error: 'file does not exist' })}\n`);

    return;
  }

  response.write(`${JSON.stringify({ status: 'pulling manifest' })}\n`);

  for (const completed of [0, 500, 1000]) {
    response.write(
      `${JSON.stringify({ status: 'pulling aa11', digest: 'sha256:aa11', total: 1000, completed })}\n`
    );
    await setImmediate();
  }

  installed.set(model, {
    name: model,
    size: 1000,
    modified_at: '',
    details: {},
  });
  response.end(`${JSON.stringify({ status: 'success' })}`);
};

/**
 * A stand-in for Ollama's API: tags, ps, version, pull and delete.
 *
 * @param {IncomingMessage} request - The request
 * @param {ServerResponse} response - The response
 * @returns {Promise<void>}
 */
const fakeOllama = async (request, response) => {
  const json = (/** @type {number} */ status, /** @type {unknown} */ body) => {
    response.statusCode = status;
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(body));
  };

  if (request.url === '/api/tags') {
    json(200, { models: [...installed.values()] });
  } else if (request.url === '/api/ps') {
    json(200, { models: [{ name: 'qwen3:8b' }] });
  } else if (request.url === '/api/version') {
    json(200, { version: '0.13.5' });
  } else if (request.url === '/api/pull') {
    const body = await bodyOf(request);

    await streamPull(body.model, response);
  } else if (request.url === '/api/delete') {
    const body = await bodyOf(request);
    const known = installed.delete(body.model);

    json(known ? 200 : 404, known ? {} : { error: 'model not found' });
  } else {
    json(404, { error: 'not found' });
  }
};

/**
 * Waits until a pull on this node has ended.
 *
 * @param {string} model - The model
 * @returns {Promise<any>} The pull
 */
const pulled = async model => {
  let pull;
  await waitUntil(
    async () => {
      const response = await d.adminFetch(`/api/v1/models?node=${nodeId}`);
      /** @type {any} */
      const body = await response.json();
      pull = body.nodes[0].pulls.find(
        (/** @type {any} */ item) => item.model === model
      );

      return pull && pull.state !== 'running';
    },
    { what: `${model} to finish` }
  );

  return pull;
};

before(async () => {
  ollama = createServer((request, response) => {
    void fakeOllama(request, response);
  });
  ollama.listen(0, '127.0.0.1');
  await once(ollama, 'listening');
  const { port } = /** @type {AddressInfo} */ (ollama.address());

  d = await startTestDaemon({
    modules: [createProvidersModule()],
    seed: {
      projects: [],
      people: [],
      accounts: [],
      settings: { providers: { ollama: { url: `http://127.0.0.1:${port}` } } },
    },
  });

  const [node] = await d.services.nodes.list();

  nodeId = node.id;
  await d.services.nodes.heartbeat(nodeId, {
    stats: {
      memory: { total: 64 * 2 ** 30 },
      arch: 'x64',
      gpus: [{ model: 'RTX 4080', vramBytes: 16 * 2 ** 30 }],
    },
  });
  await d.services.usage.record({
    nodeId,
    provider: 'ollama',
    model: 'ollama/qwen3:8b',
    role: 'swarm',
    at: 1_700_000_000_000,
  });
});

after(async () => {
  await d.stop();
  ollama.close();
});

describe('local model browser', () => {
  it('searches the catalogue with what fits each node', async () => {
    const response = await d.adminFetch(
      '/api/v1/models/catalogue?q=qwen3&runtime=ollama&tag=thinking'
    );
    assert.equal(response.status, 200);
    /** @type {any} */
    const body = await response.json();
    const qwen3 = body.models.find(
      (/** @type {any} */ m) => m.name === 'qwen3'
    );
    const small = qwen3.variants.find(
      (/** @type {any} */ v) => v.id === 'qwen3:8b'
    );
    const huge = qwen3.variants.find(
      (/** @type {any} */ v) => v.id === 'qwen3:235b'
    );

    assert.equal(small.fits[0].level, 'gpu');
    assert.match(small.fits[0].text, /fits .*'s 16 GB GPU/);
    assert.equal(huge.fits[0].level, 'none');
    assert.ok(
      body.models.every((/** @type {any} */ m) => m.runtime === 'ollama')
    );
  });

  it('lists the models on each node with when they were last used', async () => {
    const response = await d.adminFetch('/api/v1/models');
    assert.equal(response.status, 200);
    /** @type {any} */
    const body = await response.json();
    const [entry] = body.nodes;
    const ollamaModels = entry.runtimes.find(
      (/** @type {any} */ r) => r.runtime === 'ollama'
    );

    assert.equal(entry.error, null);
    assert.equal(entry.hardware.gpus[0].vramBytes, 16 * 2 ** 30);
    assert.deepEqual(ollamaModels.models[0], {
      name: 'qwen3:8b',
      sizeBytes: 5_200_000_000,
      detail: '8.2B Q4_K_M',
      context: '40K',
      modifiedAt: Date.parse('2026-12-01T10:00:00Z'),
      loaded: true,
      lastUsedAt: 1_700_000_000_000,
    });

    const table = await cli(['models', 'ls'], {
      env: { VESPIARY_SOCKET: d.socket },
    });
    assert.equal(table.code, 0, table.stderr);
    assert.match(table.stdout, /qwen3:8b/);
  });

  it('pulls a model with progress, audited, and shows it to the pickers', async () => {
    const review = await acknowledge(d, 'ollama');
    const response = await d.adminFetch('/api/v1/models/pull', {
      method: 'POST',
      body: {
        ...review,
        runtime: 'ollama',
        model: 'gemma3:4b',
      },
    });
    assert.equal(response.status, 202);
    /** @type {any} */
    const body = await response.json();
    assert.equal(body.pull.state, 'running');

    const pull = await pulled('gemma3:4b');
    assert.equal(pull.state, 'done');
    assert.equal(pull.completedBytes, 1000);
    assert.equal(pull.totalBytes, 1000);

    const audited = await d.services.audit.list({ action: 'models.pull' });
    assert.equal(audited.length, 1);

    const picker = await d.adminFetch('/api/v1/providers/ollama/models');
    /** @type {any} */
    const listed = await picker.json();
    assert.ok(
      listed.models.some((/** @type {any} */ m) => m.name === 'gemma3:4b')
    );
  });

  it('reports a pull that fails', async () => {
    const review = await acknowledge(d, 'ollama');
    await d.adminFetch('/api/v1/models/pull', {
      method: 'POST',
      body: {
        ...review,
        runtime: 'ollama',
        model: 'broken:1b',
      },
    });

    const pull = await pulled('broken:1b');
    assert.equal(pull.state, 'failed');
    assert.equal(pull.error, 'file does not exist');
  });

  it('pulls and removes over the CLI', async () => {
    const env = { VESPIARY_SOCKET: d.socket };
    const pull = await cli(
      ['models', 'pull', '--accept-terms', 'llama3.2:1b', '--node', nodeId],
      {
        env,
      }
    );
    assert.equal(pull.code, 0, pull.stderr);
    assert.match(pull.stdout, /llama3\.2:1b is ready/);

    const rm = await cli(['models', 'rm', 'llama3.2:1b'], { env });
    assert.equal(rm.code, 0, rm.stderr);
    assert.match(rm.stdout, /removed llama3\.2:1b/);

    const again = await cli(['models', 'rm', 'llama3.2:1b'], { env });
    assert.equal(again.code, 0, again.stderr);
    assert.match(again.stdout, /was not there/);

    const search = await cli(
      ['models', 'search', 'coder', '--runtime', 'mlx'],
      {
        env,
      }
    );
    assert.equal(search.code, 0, search.stderr);
    assert.match(search.stdout, /mlx-community\/Qwen3-Coder/);
  });

  it('refuses to remove an MLX model and an observer’s pull', async () => {
    const mlx = await d.adminFetch('/api/v1/models/remove', {
      method: 'POST',
      body: { runtime: 'mlx', model: 'mlx-community/Qwen3-8B-4bit' },
    });
    assert.equal(mlx.status, 400);

    const { token } = await d.services.tokens.create({
      label: 'models-observer',
      role: 'observer',
    });
    const refused = await d.httpFetch('/api/v1/models/pull', {
      method: 'POST',
      token,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ runtime: 'ollama', model: 'qwen3:4b' }),
    });
    assert.equal(refused.status, 403);

    const read = await d.httpFetch('/api/v1/models/catalogue', { token });
    assert.equal(read.status, 200);
  });

  it('refuses a model name that is not one', async () => {
    for (const model of ['../etc/passwd', '../x', '-rf', 'a b']) {
      const review = await acknowledge(d, 'ollama');
      const response = await d.adminFetch('/api/v1/models/pull', {
        method: 'POST',
        body: {
          ...review,
          runtime: 'ollama',
          model,
        },
      });
      assert.equal(response.status, 400, model);
    }
  });
});

describe('models pull --wait', () => {
  it('asks a node again after an error and never takes a lost pull for done', async () => {
    const pull = {
      runtime: 'ollama',
      model: 'qwen3:8b',
      state: 'running',
      status: 'pulling',
      totalBytes: 0,
    };
    const answers = [
      { nodes: [{ error: 'gpu-box is offline', pulls: [] }] },
      { nodes: [{ error: null, pulls: [] }] },
    ];
    /** @type {string[]} */
    const warned = [];
    const ctx = /** @type {any} */ ({
      out: {
        json: false,
        info: () => {},
        warn: (/** @type {string} */ text) => warned.push(text),
      },
    });
    const client = /** @type {any} */ ({ get: async () => answers.shift() });

    await assert.rejects(followPull(ctx, { client, node: 'n1', pull }), {
      exitCode: 1,
      message: /no longer listed/,
    });
    assert.deepEqual(warned, ['gpu-box is offline: asking again']);
  });
});
