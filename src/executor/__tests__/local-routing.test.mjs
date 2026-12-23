import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { defaultSettings } from '#config/settings.mjs';
import { createMlxAdapter } from '#providers/local/index.mjs';
import {
  createExecutorHarness,
  createSourceRepo,
  FAKE_AGENT,
  waitForState,
} from '#test/executor.mjs';
import { createModelServer } from '#test/model-server.mjs';
import { waitUntil } from '#test/wait.mjs';

import { PermanentJobError } from '../errors.mjs';
import { nodeAvailability, providerLimits } from '../leasing.mjs';
import { chooseModel } from '../prepare.mjs';

/** @import { Settings } from '#config/types.d.ts' */
/** @import { ExecutorRuntime, TrackedJob } from '../types.d.ts' */

/**
 * An executor runtime that only has settings.
 *
 * @param {Settings['providers']} providers - The `providers` section
 * @returns {ExecutorRuntime} The runtime
 */
const runtimeWith = providers =>
  /** @type {ExecutorRuntime} */ (
    /** @type {unknown} */ ({
      ctx: { services: { settings: { get: async () => providers } } },
    })
  );

/**
 * A tracked job of a provider with a model.
 *
 * @param {string} provider - The job's provider
 * @returns {TrackedJob} The job
 */
const jobOf = provider =>
  /** @type {TrackedJob} */ (
    /** @type {unknown} */ ({
      state: { job: { provider, model: 'm', kind: 'task', mode: 'rw' } },
    })
  );

describe('local model routing', () => {
  it('reports missing CLIs and stopped runtimes even with no satellite fallback policy', async () => {
    const settings = defaultSettings();
    const runtime = /** @type {ExecutorRuntime} */ (
      /** @type {unknown} */ ({
        paths: { home: 'unused' },
        ctx: {
          config: { cluster: { mode: 'satellite' } },
          services: {
            settings: {
              get: async (/** @type {keyof Settings} */ key) => settings[key],
            },
            accounts: { list: async () => [] },
          },
        },
        detector: {
          status: async (/** @type {string} */ id) => ({
            detected: {
              installed: id !== 'codex',
              local: id === 'ollama' ? { running: false } : undefined,
            },
            login: { authenticated: null },
          }),
        },
      })
    );
    const report = await nodeAvailability(runtime);
    assert.equal(report?.ollama, 'is unavailable');
    if (process.platform !== 'darwin') {
      assert.equal(report?.codex, 'is unavailable');
      assert.equal(report?.claude, undefined);
    }
  });

  it('leases no job of a local provider the node cannot run', async () => {
    const providers = defaultSettings().providers;
    const linux = await providerLimits(runtimeWith(providers), {
      platform: 'linux',
      arch: 'x64',
    });
    assert.deepEqual(linux, { ollama: 1, mlx: 0 });

    const intelMac = await providerLimits(runtimeWith(providers), {
      platform: 'darwin',
      arch: 'x64',
    });
    assert.equal(intelMac.mlx, 0);
    assert.equal(intelMac.ollama, 1);

    // A Mac runs local models only: every other provider is held at 0.
    const appleSilicon = await providerLimits(runtimeWith(providers), {
      platform: 'darwin',
      arch: 'arm64',
    });
    assert.deepEqual(appleSilicon, {
      claude: 0,
      codex: 0,
      opencode: 0,
      grok: 0,
      copilot: 0,
      perplexity: 0,
      ollama: 1,
      mlx: 1,
    });

    const disabled = await providerLimits(
      runtimeWith({
        ...providers,
        ollama: { ...providers.ollama, enabled: false, maxConcurrentJobs: 4 },
      }),
      { platform: 'linux', arch: 'x64' }
    );
    assert.equal(disabled.ollama, 0);
  });

  it('fails a job on a platform its runtime lacks as retryable', async () => {
    const all = defaultSettings();
    const adapter = createMlxAdapter({ platform: 'linux', arch: 'x64' });
    const detected = await adapter.detect({
      settings: all.providers.mlx,
      allProviders: all.providers,
    });

    assert.throws(
      () => chooseModel(jobOf('mlx'), all, detected),
      error => {
        assert.ok(!(error instanceof PermanentJobError));
        assert.equal(/** @type {any} */ (error).code, 'E_UNAVAILABLE');

        return true;
      }
    );

    const noModel = /** @type {TrackedJob} */ (
      /** @type {unknown} */ ({
        state: { job: { provider: 'ollama', model: null, kind: 'task' } },
      })
    );
    assert.throws(
      () => chooseModel(noModel, all, { installed: true }),
      PermanentJobError
    );
  });
});

for (const [when, gone] of /** @type {const} */ ([
  ['before a job is prepared', 'enqueue'],
  ['while a job is prepared', 'prepare'],
])) {
  it(`starts no local-model job when its model server goes away ${when}, and keeps the job for later`, async t => {
    const h = await createExecutorHarness();
    const source = await createSourceRepo();
    h.track(source);
    const executor = h.executor();
    t.after(async () => {
      await executor.stop();
      await h.cleanup();
    });
    const server = await createModelServer();
    await h.services.settings.update('providers', {
      ollama: { url: server.url, model: 'm', command: process.execPath },
      opencode: { command: FAKE_AGENT },
    });
    await h.services.projects.create({
      name: 'demo',
      sourceKind: 'path',
      source,
    });
    const lease = t.mock.method(h.services.queue, 'lease');
    await executor.start();
    // The node has found the server by now, so only a look at launch can tell.
    // Without it, the node would leave the job in the queue.
    await waitUntil(
      () =>
        server.requests.length > 0 &&
        lease.mock.calls.some(
          ({ arguments: [node] }) => !node.unavailable?.ollama
        ),
      { what: 'a node that can run the job' }
    );
    // The prompt is written after the clone, one of the last steps.
    const context = t.mock.method(h.services.memories, 'context', async () => {
      if (gone === 'prepare') {
        await server[Symbol.asyncDispose]();
      }

      return '';
    });
    if (gone === 'enqueue') {
      await server[Symbol.asyncDispose]();
    }
    const job = await h.services.queue.enqueue(
      {
        project: 'demo',
        title: 'Private',
        prompt: 'x',
        provider: 'ollama',
        maxAttempts: 1,
      },
      { by: 'test' }
    );
    const ended = await waitForState(h.services, job.id, [
      'running',
      'failed',
      'parked',
      'succeeded',
    ]);

    assert.equal(ended.state, 'parked');
    assert.equal(ended.error, `nothing answers at ${server.url}`);
    assert.deepEqual(h.eventsOf('job.started'), []);
    assert.equal(context.mock.callCount(), gone === 'prepare' ? 1 : 0);
  });
}
