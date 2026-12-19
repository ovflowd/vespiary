import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { defaultSettings } from '#config/settings.mjs';
import { createMlxAdapter } from '#providers/local/index.mjs';
import { createExecutorHarness } from '#test/executor.mjs';
import { createProject } from '#test/services.mjs';

import { selectAccount } from '../account-lending.mjs';
import { PermanentJobError } from '../errors.mjs';
import { nodeAvailability, providerLimits } from '../leasing.mjs';
import { chooseModel } from '../prepare.mjs';
import { createRuntime } from '../runtime.mjs';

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
            accounts: { list: async () => [], verified: async () => false },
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
      assert.equal(report?.claude, 'is unverified');
    }
  });

  it('leases a verified pin even when the highest weight Claude key is unverified', async () => {
    await using h = await createExecutorHarness();
    const runtime = createRuntime(h.ctx, {}, { release: () => {} });
    const { accounts, queue } = h.services;
    const project = await createProject(h.services);
    const key = /** @type {const} */ ({
      provider: 'claude',
      authKind: 'api_key',
      secret: 'synthetic',
    });
    const a = await accounts.create({ ...key, label: 'A', weight: 2 });
    const b = await accounts.create({ ...key, label: 'B', weight: 1 });
    await accounts.verifyRun('claude', b.id, true);
    for (const account of [a, b]) {
      await queue.enqueue(
        {
          project: project.name,
          title: account.label,
          prompt: 'test',
          provider: 'claude',
          accountId: account.id,
        },
        { by: 'test' }
      );
    }
    const unavailable = await nodeAvailability(runtime);
    const request = { nodeId: h.ctx.nodeId, unavailable };
    const leased = await queue.lease(request);
    assert.equal(leased?.accountId, b.id);
    assert.equal(unavailable.claude, undefined);
    const blocked = await queue.lease(request);
    assert.equal(blocked, null);
  });

  it('checks original Grok jobs again after the lease', async () => {
    let verified = false;
    const runtime = /** @type {ExecutorRuntime} */ (
      /** @type {unknown} */ ({
        paths: { home: 'unused' },
        timings: { accountCooldownMs: 0 },
        ctx: {
          services: {
            settings: { getAll: async () => defaultSettings() },
            accounts: {
              pick: async () => null,
              verified: async () => verified,
            },
          },
        },
        detector: {
          status: async () => ({
            detected: { installed: true },
            login: { authenticated: true },
          }),
        },
      })
    );
    const item = jobOf('grok');
    item.state.job.metadata = {};
    await assert.rejects(selectAccount(runtime, item), /unverified/);
    verified = true;
    const credential = await selectAccount(runtime, item);
    assert.equal(credential, null);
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
