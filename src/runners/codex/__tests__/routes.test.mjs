import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { createCodexDriver } from '#test/codex-driver.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { waitUntil } from '#test/wait.mjs';

import { createRunnerFiles } from '../../files.mjs';
import { createRunnersModule } from '../../index.mjs';
import { createReconciler } from '../../reconciler.mjs';
import { endsLiveWork } from '../../routes.mjs';
import { START_MARKER } from '../constants.mjs';
import { codexInstallManifest } from '../install.mjs';
import { codexLayout } from '../manifest.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */

const API = '/api/v1/runners';

describe('codex runner routes', () => {
  /** @type {TestDaemon} */
  let d;
  /** @type {string} */
  let dir;
  /** @type {ReturnType<typeof createCodexDriver>} */
  let driver;
  /** @type {any} */
  let deps;
  /** @type {ReturnType<typeof codexLayout>} */
  let layout;

  /**
   * @param {string} path
   * @param {{ method?: string, body?: unknown }} [init]
   */
  const call = async (path, init = {}) => {
    const response = await d.adminFetch(`${API}${path}`, init);
    const text = await response.text();
    return {
      status: response.status,
      headers: response.headers,
      body: text ? JSON.parse(text) : null,
    };
  };

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'vespiary-codex-routes-'));
    const manifest = codexInstallManifest(
      /** @type {any} */ ({
        instances: 1,
        root: join(dir, 'root'),
        vespiaryHome: join(dir, 'home'),
        daemonPort: 7700,
        firstUid: 62_001,
      })
    );
    layout = codexLayout(manifest);
    await mkdir(layout.config(1), { recursive: true });
    await mkdir(layout.codexHome(1), { recursive: true });
    await mkdir(layout.outDir, { recursive: true });
    await mkdir(layout.logsDir, { recursive: true });
    driver = createCodexDriver({
      layout,
      env: { FAKE_CODEX_LOGIN_MS: '1500' },
    });
    deps = {
      driver,
      probe: async () => ({ ok: false, body: null, error: 'unused' }),
      files: createRunnerFiles(),
      readManifest: async () => null,
      readCodexManifest: async () => manifest,
    };
    d = await startTestDaemon({
      modules: [createRunnersModule({ ...deps, intervalMs: 3_600_000 })],
    });
  });

  after(async () => {
    await driver.stopAll();
    await d.stop();
    await rm(dir, { recursive: true, force: true });
  });

  it('refuses Codex pools while the experimental setting is off', async () => {
    const added = await call('', {
      method: 'POST',
      body: { kind: 'codex', node: d.daemon.ctx.nodeId, instances: 1 },
    });

    assert.equal(added.status, 409);
    assert.match(added.body.error.message, /runners\.codex\.enabled/);

    const listed = await call('');
    const codex = listed.body.kinds.find(
      (/** @type {any} */ kind) => kind.id === 'codex'
    );

    assert.deepEqual(
      [codex.experimental, codex.enabled, codex.shape],
      [true, false, 'standalone']
    );
  });

  it('adds, starts and pairs an instance; audits the pairing, never the code', async () => {
    await d.services.settings.update('runners', { codex: { enabled: true } });

    const withSecret = await call('', {
      method: 'POST',
      body: {
        kind: 'codex',
        node: d.daemon.ctx.nodeId,
        instances: 1,
        name: 'codex',
        secret: 'nope',
      },
    });

    assert.equal(withSecret.status, 400);

    const added = await call('', {
      method: 'POST',
      body: {
        kind: 'codex',
        node: d.daemon.ctx.nodeId,
        instances: 1,
        name: 'codex',
      },
    });

    assert.equal(added.status, 201);

    const secret = await call('/codex/secret', {
      method: 'PUT',
      body: { secret: 'nope' },
    });

    assert.equal(secret.status, 400);
    await writeFile(join(layout.codexHome(1), 'auth.json'), '{}');

    const started = await call('/codex/start', { method: 'POST', body: {} });

    assert.equal(started.status, 202);
    await createReconciler(d.daemon.ctx, deps).tick();
    await waitUntil(
      () =>
        existsSync(
          join(
            layout.codexHome(1),
            'app-server-control',
            'app-server-control.sock'
          )
        ),
      { what: 'the control socket' }
    );

    const paired = await call('/codex/pair', {
      method: 'POST',
      body: { slot: 1 },
    });

    assert.equal(paired.status, 200);
    assert.equal(paired.body.code, 'ABCD-EFGH');
    assert.equal(paired.headers.get('cache-control'), 'no-store');

    const audit = await d.services.audit.list({ action: 'runner.pair' });

    assert.equal(audit.length, 1);
    assert.deepEqual(audit[0]?.data, { slot: 1, outcome: 'pairing started' });
    assert.doesNotMatch(JSON.stringify(audit), /ABCD-EFGH|qr-payload/);

    const logs = await call('/codex/logs');

    assert.ok(logs.body.lines.includes(START_MARKER));
    assert.doesNotMatch(JSON.stringify(logs.body), /ABCD-EFGH/);

    const doctor = await call('/doctor');
    const names = new Set(
      doctor.body.checks.map((/** @type {any} */ check) => check.name)
    );

    assert.ok(names.has('codex enabled'));
    assert.ok(names.has('pool codex launch'));
    assert.ok(!names.has('install'), 'no Claude install needed');
  });

  it('signs an instance in and reports where the sign-in is', async () => {
    const started = await call('/codex/login', { method: 'POST', body: {} });

    assert.equal(started.status, 200);
    assert.equal(started.body.state, 'waiting_for_user');
    assert.equal(started.body.userCode, 'WXYZ-1234');

    await waitUntil(
      async () => {
        const state = await call('/codex/login?slot=1');

        return state.body.state === 'done';
      },
      { what: 'the sign-in to finish' }
    );

    const audit = await d.services.audit.list({ action: 'runner.login' });

    assert.doesNotMatch(JSON.stringify(audit), /WXYZ-1234/);
  });

  it('asks before a drain, restart or shrink ends Codex turns, and audits no refused pairing', async () => {
    const r = createReconciler(d.daemon.ctx, deps);

    await r.tick();

    const shown = await call('/codex');

    assert.equal(shown.body.local, true);
    assert.equal(shown.body.slots[0].status.state, 'running');

    for (const action of ['drain', 'restart']) {
      const refused = await call(`/codex/${action}`, {
        method: 'POST',
        body: {},
      });

      assert.equal(refused.status, 409, action);
      assert.equal(refused.body.error.details.confirm, 'force');
      assert.equal(refused.body.error.details.live, 1);
      assert.match(refused.body.error.message, /Codex turns/);
    }

    const grown = await call('/codex', {
      method: 'PATCH',
      body: { instances: 2 },
    });

    assert.equal(grown.status, 200);

    const shrink = await call('/codex', {
      method: 'PATCH',
      body: { instances: 1 },
    });

    assert.equal(shrink.status, 409);
    assert.match(shrink.body.error.message, /ChatGPT login, paired devices/);

    const forcedShrink = await call('/codex?force=true', {
      method: 'PATCH',
      body: { instances: 1 },
    });

    assert.equal(forcedShrink.status, 200);

    const drained = await call('/codex/drain', {
      method: 'POST',
      body: { force: true },
    });

    assert.equal(drained.status, 202);
    await r.tick();
    await waitUntil(() => driver.running.size === 0, {
      what: 'the server to stop',
    });
    await r.tick();

    const pairings = await d.services.audit.list({ action: 'runner.pair' });
    const refused = await call('/codex/pair', { method: 'POST', body: {} });

    assert.equal(refused.status, 409);
    assert.match(refused.body.error.message, /not running/);

    const afterRefusal = await d.services.audit.list({
      action: 'runner.pair',
    });

    assert.equal(afterRefusal.length, pairings.length);
  });
});

/**
 * A pool of a kind in a state, for `endsLiveWork`.
 *
 * @param {string} kind - The kind
 * @param {string} [state] - Its state
 * @returns {any} The pool
 */
const poolOf = (kind, state = 'running') => ({ kind, status: { state } });

describe('endsLiveWork', () => {
  it('is a stop for Claude pools, and drain, restart or a failed start for Codex', () => {
    assert.equal(endsLiveWork(poolOf('claude'), 'stop'), true);
    assert.equal(endsLiveWork(poolOf('claude'), 'drain'), false);
    assert.equal(endsLiveWork(poolOf('claude'), 'restart'), false);
    assert.equal(endsLiveWork(poolOf('codex'), 'drain'), true);
    assert.equal(endsLiveWork(poolOf('codex'), 'restart'), true);
    assert.equal(endsLiveWork(poolOf('codex'), 'start'), false);
    assert.equal(endsLiveWork(poolOf('codex', 'failed'), 'start'), true);
  });
});
