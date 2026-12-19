import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { after, before, describe, it } from 'node:test';

import { createProvidersModule } from '#providers/index.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { acknowledge } from '#test/terms.mjs';

import { cli } from './fixtures/cli.mjs';

/** @import { Server } from 'node:http' */
/** @import { AddressInfo } from 'node:net' */
/** @import { TestDaemon } from '#test/types.d.ts' */

/** @type {TestDaemon} */
let d;
/** @type {Server} */
let ollama;

const TAGS = {
  models: [
    {
      name: 'qwen3-coder:30b',
      size: 18_600_000_000,
      details: { parameter_size: '30.5B', quantization_level: 'Q4_K_M' },
    },
  ],
};

before(async () => {
  // A stand-in for Ollama's API: the two routes detection reads.
  ollama = createServer((request, response) => {
    const body = request.url === '/api/tags' ? TAGS : { version: '0.13.5' };
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(body));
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
      settings: {
        providers: {
          codex: { preferredModels: ['gpt-5.5'] },
          ollama: {
            url: `http://127.0.0.1:${port}`,
          },
        },
      },
    },
  });
  const review = await acknowledge(d, 'ollama');
  const response = await d.adminFetch('/api/v1/settings/providers', {
    method: 'PATCH',
    body: {
      ...review,
      ollama: { model: 'qwen3-coder:30b' },
    },
  });
  assert.equal(response.status, 200);
});

after(async () => {
  await d.stop();
  ollama.close();
});

describe('local models', () => {
  it('lists a local runtime model over the API and the CLI', async () => {
    const response = await d.adminFetch('/api/v1/providers/ollama/models');
    assert.equal(response.status, 200);
    /** @type {any} */
    const body = await response.json();
    assert.equal(body.running, true);
    assert.equal(body.version, '0.13.5');
    assert.equal(body.modelPulled, true);
    assert.deepEqual(body.models, [
      {
        name: 'qwen3-coder:30b',
        size: 18_600_000_000,
        detail: '30.5B Q4_K_M',
        configured: true,
        toolProblem: 'no valid ping tool call. Choose a tool-calling model',
        tools:
          'research only — no valid ping tool call. Choose a tool-calling model',
      },
    ]);

    const table = await cli(['providers', 'models', 'ollama', '--refresh'], {
      env: { VESPIARY_SOCKET: d.socket },
    });
    assert.equal(table.code, 0, table.stderr);
    assert.match(table.stdout, /qwen3-coder:30b/);
    assert.match(table.stdout, /18\.6 GB/);
    assert.match(table.stdout, /\(running\)/);

    const show = await cli(['providers', 'show', 'ollama'], {
      env: { VESPIARY_SOCKET: d.socket },
    });
    assert.equal(show.code, 0, show.stderr);
    assert.match(show.stdout, /server: +http:\/\/127\.0\.0\.1:\d+ \(running\)/);
  });

  it('lists preferred models for a remote provider', async () => {
    const response = await d.adminFetch('/api/v1/providers/codex/models');
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.models[0].name, 'gpt-5.5');
    assert.deepEqual(result.models[0].efforts, ['low', 'medium', 'high']);
  });

  it('refuses an account for a local model provider', async () => {
    const response = await d.adminFetch('/api/v1/accounts', {
      method: 'POST',
      body: { provider: 'ollama', label: 'gpu', authKind: 'cli_login' },
    });
    assert.equal(response.status, 400);
  });

  it('prints the runtime install plan', async () => {
    const plan = await cli([
      'install',
      'runtime',
      'ollama',
      '--model',
      'qwen3-coder:30b',
      '--no-install',
      '--print',
    ]);
    assert.equal(plan.code, 0, plan.stderr);
    assert.equal(plan.stdout.trim(), 'ollama pull qwen3-coder:30b');
  });
});
