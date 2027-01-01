import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { isAccessible } from '#core/fs.mjs';
import { createLogger } from '#core/logger.mjs';
import { cleanupRunner } from '#runners/__tests__/cleanup.mjs';
import { assertAccessible } from '#runners/__tests__/paths.mjs';
import { createRunnerFiles } from '#runners/files.mjs';
import { requireKindEnabled, runnerKind } from '#runners/kinds.mjs';
import { createReconciler } from '#runners/reconciler.mjs';
import { watchRunners } from '#runners/watch.mjs';
import { createCodexDriver } from '#test/codex-driver.mjs';
import { TEST_NODE_ID } from '#test/constants.mjs';
import { holdAfter } from '#test/hold-after.mjs';
import { createTestServices } from '#test/services.mjs';
import { waitUntil } from '#test/wait.mjs';

import {
  codexTarget,
  loginView,
  pairInstance,
  startLogin,
} from '../access.mjs';
import { LOGIN_CODE_TTL_MS } from '../constants.mjs';
import { codexInstallManifest } from '../install.mjs';
import { settleLogin } from '../login-state.mjs';
import {
  codexLayout,
  codexLoginUnit,
  codexPairUnit,
  codexResetUnit,
  codexUnit,
} from '../manifest.mjs';
import { codexPoolState, instanceState } from '../reconciler.mjs';
import { isAuthError } from '../status.mjs';
import { hasControlSocket } from './control-socket.mjs';

/** @import { TestServices } from '#test/types.d.ts' */

describe('codex runner reconciler', () => {
  /** @type {TestServices} */
  let t;
  /** @type {string} */
  let dir;
  /** @type {ReturnType<typeof codexInstallManifest>} */
  let manifest;
  /** @type {ReturnType<typeof codexLayout>} */
  let layout;
  /** @type {ReturnType<typeof createCodexDriver>} */
  let driver;
  /** @type {any} */
  let ctx;
  /** @type {any} */
  let deps;

  beforeEach(async () => {
    t = await createTestServices();
    dir = await mkdtemp(join(tmpdir(), 'vespiary-codex-'));
    await t.services.nodes.register({
      id: TEST_NODE_ID,
      name: 'test',
      role: 'standalone',
      version: '0.0.0',
    });
    manifest = codexInstallManifest(
      /** @type {any} */ ({
        instances: 2,
        root: join(dir, 'root'),
        vespiaryHome: join(dir, 'home'),
        daemonPort: 7700,
        firstUid: 62_001,
      })
    );
    layout = codexLayout(manifest);

    for (const n of [1, 2]) {
      await mkdir(layout.config(n), { recursive: true });
      await mkdir(layout.codexHome(n), { recursive: true });
      await mkdir(layout.work(n), { recursive: true });
    }

    await mkdir(layout.outDir, { recursive: true });
    await mkdir(layout.logsDir, { recursive: true });
    driver = createCodexDriver({ layout, env: { FAKE_CODEX_LOGIN_MS: '50' } });
    ctx = {
      services: t.services,
      nodeId: TEST_NODE_ID,
      log: createLogger({ level: 'silent' }),
      clock: t.clock,
      events: t.events,
      url: () => 'http://127.0.0.1:7700',
      isLeader: () => true,
    };
    deps = {
      driver,
      probe: async () => ({ ok: false, body: null, error: 'unused' }),
      files: createRunnerFiles(),
      readManifest: async () => null,
      readCodexManifest: async () => manifest,
    };
  });

  afterEach(() => cleanupRunner(driver, t, dir));

  /**
   * Turns the experimental kind on.
   *
   * @returns {Promise<void>}
   */
  const enable = async () => {
    await t.services.settings.update('runners', { codex: { enabled: true } });
  };

  /**
   * Adds a Codex pool of one instance.
   *
   * @param {Record<string, unknown>} [options] - Kind options
   * @returns {Promise<any>} The pool
   */
  const addPool = (options = {}) =>
    t.services.runners.addPool({
      node: TEST_NODE_ID,
      kind: 'codex',
      name: 'codex',
      instances: 1,
      options,
    });

  /**
   * The stored state of the pool and of its first instance.
   *
   * @param {string} id - The pool
   * @returns {Promise<{ pool: string, slot: any }>} The states
   */
  const statusOf = async id => {
    const pool = await t.services.runners.getPool(id);
    const slots = await t.services.runners.listSlots(id);

    return { pool: pool.status.state, slot: slots[0]?.status };
  };

  /**
   * Waits until the fake has written the sign-in to CODEX_HOME.
   *
   * @returns {Promise<void>}
   */
  const signIn = async () => {
    const target = await codexTarget(ctx, deps, { pool: 'codex' });
    const view = await startLogin(ctx, deps, target, { pollMs: 20 });

    assert.equal(view.state, 'waiting_for_user');
    assert.equal(view.url, 'https://auth.openai.com/codex/device');
    assert.equal(view.userCode, 'WXYZ-1234');
    await waitUntil(() => !driver.running.has(codexLoginUnit(1)), {
      what: 'the sign-in to end',
    });
  };

  /**
   * Ticks until an instance's reset has run and been seen to end: the
   * reconciler starts it without waiting.
   *
   * @param {ReturnType<typeof createReconciler>} r - The reconciler
   * @param {number} n - The instance
   * @returns {Promise<void>}
   */
  const tickThroughReset = async (r, n) => {
    await waitUntil(
      async () => {
        await r.tick();

        return (
          driver.calls.includes(`start ${codexResetUnit(n)}`) &&
          !driver.running.has(codexResetUnit(n))
        );
      },
      { what: `instance ${n} to be reset` }
    );
    // The tick after the oneshot ends is the one that sees it did.
    await r.tick();
  };

  it('runs nothing until runners.codex.enabled is on', async () => {
    const pool = await addPool();

    await t.services.runners.setDesired(pool.id, { desired: 'running' });
    await createReconciler(ctx, deps).tick();

    assert.deepEqual(driver.calls, []);
    const disabledSeen = await statusOf(pool.id);

    assert.equal(disabledSeen.pool, 'disabled');
    const settings = await t.services.settings.get('runners');
    assert.throws(
      () => requireKindEnabled(runnerKind('codex'), settings, 'cannot add'),
      /experimental and off/
    );
    await assert.rejects(
      codexTarget(ctx, deps, { pool: 'codex' }),
      /experimental and off/
    );
    requireKindEnabled(runnerKind('claude'), settings, 'never refused');
  });

  it('gives an instance of a pool that was removed meanwhile no token', async context => {
    await enable();
    const pool = await addPool();
    await t.services.runners.setDesired(pool.id, { desired: 'running' });
    const removed = holdAfter(
      context,
      t.store,
      sql => sql.startsWith('INSERT INTO api_tokens'),
      async () => {
        await t.store.run('DELETE FROM runner_slots WHERE pool_id = ?', [
          pool.id,
        ]);
        await t.store.run('DELETE FROM runner_pools WHERE id = ?', [pool.id]);
      }
    );
    await createReconciler(ctx, deps).tick();
    const { status } = await removed;
    assert.equal(status, 'fulfilled');
    const live = await t.services.tokens.list();
    assert.deepEqual(
      live.filter(({ role }) => role === 'runner'),
      []
    );
  });

  it('writes flags, config and a runner token, and fails without a login', async () => {
    await enable();
    const pool = await addPool();
    const r = createReconciler(ctx, deps);

    await t.services.runners.setDesired(pool.id, { desired: 'running' });
    await r.tick();
    assert.deepEqual(driver.calls, [`start ${codexUnit(1)}`]);

    const env = await readFile(join(layout.config(1), 'codex.env'), 'utf8');
    const config = await readFile(
      join(layout.config(1), 'config.toml'),
      'utf8'
    );
    const mcp = await readFile(join(layout.config(1), 'mcp.env'), 'utf8');
    const mcpMode = await stat(join(layout.config(1), 'mcp.env'));

    assert.equal(mcpMode.mode & 0o777, 0o600, 'the token is for systemd only');

    assert.equal(
      env,
      'CODEX_ARGS=app-server --remote-control --listen unix://\n'
    );
    assert.match(config, /^url = "http:\/\/127\.0\.0\.1:7700\/mcp"$/m);
    assert.match(config, /^bearer_token_env_var = "VESPIARY_MCP_TOKEN"$/m);
    assert.match(config, /^ignore_default_excludes = false$/m);
    assert.doesNotMatch(config, /vsp_/);

    const token = mcp.trim().split('=')[1] ?? '';
    const verified = await t.services.tokens.verify(token);

    assert.equal(verified?.role, 'runner');
    assert.equal(verified?.scope, `runner:${pool.id}/1`);

    await waitUntil(() => !driver.running.has(codexUnit(1)), {
      what: 'the server to refuse running without a login',
    });
    await r.tick();

    const seen = await statusOf(pool.id);

    assert.equal(seen.pool, 'failed');
    assert.match(String(seen.slot.lastError), /requires ChatGPT/);
  });

  it('signs an instance in with a device code, then pairs a device once', async () => {
    await enable();
    const pool = await addPool();
    const r = createReconciler(ctx, deps);

    await signIn();
    await r.tick();

    let seen = await statusOf(pool.id);

    assert.equal(seen.slot.signedIn, true);
    // The file is systemd's to write and stays, without the code.
    assert.equal(readFileSync(layout.loginOut(1), 'utf8'), '', 'code gone');

    await t.services.runners.setDesired(pool.id, { desired: 'running' });
    await r.tick();
    await waitUntil(() => hasControlSocket(layout, 1), {
      what: 'the control socket',
    });
    await r.tick();
    seen = await statusOf(pool.id);
    assert.equal(seen.pool, 'running');

    const target = await codexTarget(ctx, deps, { pool: 'codex' });
    const paired = await pairInstance(ctx, deps, target);

    assert.equal(paired.code, 'ABCD-EFGH');
    assert.ok(paired.expiresAt > Date.now());
    assert.doesNotMatch(JSON.stringify(paired), /qr-payload/);
    assert.equal(readFileSync(layout.pairOut(1), 'utf8'), '', 'code not kept');

    const view = await loginView(deps, target, { now: t.clock.now() });

    assert.equal(view.state, 'done');
  });

  it('empties the output of a sign-in only once Codex no longer writes to it', async () => {
    const path = layout.loginOut(1);
    const settle = (/** @type {string} */ activeState) =>
      settleLogin(
        deps,
        /** @type {any} */ ({
          slot: { n: 1, status: {} },
          layout,
          unit: { activeState },
          now: t.clock.now(),
        })
      );

    await writeFile(path, 'Successfully logged in\n');
    const running = await settle('active');
    assert.equal(running.signedIn, true);
    assert.notEqual(readFileSync(path, 'utf8'), '');

    await settle('inactive');
    assert.equal(readFileSync(path, 'utf8'), '');
  });

  it(
    "deletes root's output of an install from before, which the daemon cannot empty",
    { skip: process.getuid?.() === 0 },
    async () => {
      await writeFile(layout.pairOut(1), 'code', { mode: 0o400 });
      await deps.files.clear(layout.pairOut(1));
      await assertAccessible(layout.pairOut(1), false);
    }
  );

  it('never restarts a running instance for a new sign-in, and says it needs one', async () => {
    await enable();
    await writeFile(join(layout.codexHome(1), 'auth.json'), '{}');
    const pool = await addPool();
    const r = createReconciler(ctx, deps);

    await t.services.runners.setDesired(pool.id, { desired: 'running' });
    await r.tick();
    await waitUntil(() => driver.running.has(codexUnit(1)), {
      what: 'the server',
    });
    await signIn();
    await r.tick();
    assert.ok(
      !driver.calls.includes(`restart ${codexUnit(1)}`),
      'running turns are not cut short'
    );

    let seen = await statusOf(pool.id);

    assert.equal(seen.slot.signedIn, true);
    assert.equal(seen.slot.needsRestart, true);
    await r.tick();
    seen = await statusOf(pool.id);
    assert.equal(seen.slot.needsRestart, true, 'until it restarts');

    await t.services.runners.setDesired(pool.id, { restart: true });
    await r.tick();
    assert.ok(driver.calls.includes(`restart ${codexUnit(1)}`));
    seen = await statusOf(pool.id);
    assert.equal(seen.slot.needsRestart, false);
  });

  it('dates a device code from when Codex printed it, not from each read', async () => {
    await enable();
    await addPool();
    const target = await codexTarget(ctx, deps, { pool: 'codex' });
    const printed = Date.now() - 60_000;
    const alive = {
      ...deps,
      driver: {
        ...driver,
        show: async (/** @type {string[]} */ units) =>
          new Map(
            units.map(unit => [
              unit,
              {
                activeState: 'active',
                subState: 'running',
                mainPid: 1,
                result: 'success',
              },
            ])
          ),
      },
    };

    await writeFile(
      layout.loginOut(1),
      [
        'Follow these steps to sign in with ChatGPT using device code authorization:',
        '',
        '1. Open this link in your browser and sign in to your account',
        '   https://auth.openai.com/codex/device',
        '',
        '2. Enter this one-time code (expires in 15 minutes)',
        '   WXYZ-1234',
        '',
      ].join('\n')
    );
    await utimes(layout.loginOut(1), printed / 1000, printed / 1000);

    const first = await loginView(alive, target, { now: Date.now() });
    const later = await loginView(alive, target, {
      now: Date.now() + 300_000,
    });
    const written = await stat(layout.loginOut(1));

    assert.equal(first.state, 'waiting_for_user');
    assert.equal(
      first.expiresAt,
      Math.floor(written.mtimeMs) + LOGIN_CODE_TTL_MS
    );
    assert.ok(
      Math.abs(Number(first.expiresAt) - printed - LOGIN_CODE_TTL_MS) < 1000
    );
    assert.equal(later.expiresAt, first.expiresAt);
  });

  it('shows a pairing code to one admin at a time', async () => {
    await enable();
    await writeFile(join(layout.codexHome(1), 'auth.json'), '{}');
    const pool = await addPool();
    const r = createReconciler(ctx, deps);

    await t.services.runners.setDesired(pool.id, { desired: 'running' });
    await r.tick();
    await waitUntil(() => hasControlSocket(layout, 1), {
      what: 'the control socket',
    });

    const target = await codexTarget(ctx, deps, { pool: 'codex' });
    const results = await Promise.allSettled([
      pairInstance(ctx, deps, target),
      pairInstance(ctx, deps, target),
    ]);
    const codes = results.flatMap(result =>
      result.status === 'fulfilled' ? [result.value.code] : []
    );
    const refusals = results.flatMap(result =>
      result.status === 'rejected' ? [String(result.reason.message)] : []
    );

    assert.deepEqual(codes, ['ABCD-EFGH']);
    assert.equal(refusals.length, 1);
    assert.match(refusals[0] ?? '', /being made/);
    assert.equal(
      driver.calls.filter(call => call === `run ${codexPairUnit(1)}`).length,
      1
    );
  });

  it('resets an instance once its pool is removed, before another pool gets it', async () => {
    await enable();
    await writeFile(join(layout.codexHome(1), 'auth.json'), '{}');
    await writeFile(join(layout.work(1), 'left-behind.txt'), 'x');
    const pool = await addPool();
    const r = createReconciler(ctx, deps);

    await r.tick();

    const firstOwner = await readFile(join(layout.config(1), 'owner'), 'utf8');

    assert.equal(firstOwner.trim(), pool.id);
    await t.services.runners.removePool(pool.id);

    // A new pool before the next tick must not inherit the old login.
    const next = await addPool();

    await assert.rejects(
      codexTarget(ctx, deps, { pool: 'codex' }),
      /being reset/
    );
    await r.tick();
    assert.ok(
      driver.calls.includes(`start ${codexResetUnit(1)}`),
      'started without waiting for it'
    );
    await tickThroughReset(r, 1);

    await assertAccessible(join(layout.codexHome(1), 'auth.json'), false);
    await assertAccessible(join(layout.work(1), 'left-behind.txt'), false);
    await assertAccessible(layout.codexHome(1), true, 'CODEX_HOME kept');
    const nextOwner = await readFile(join(layout.config(1), 'owner'), 'utf8');

    assert.equal(nextOwner.trim(), next.id);

    const seen = await statusOf(next.id);

    assert.notEqual(seen.slot.signedIn, true);
    await codexTarget(ctx, deps, { pool: 'codex' });
  });

  it('stops and resets the instances a pool shrinks away, and runs the rest', async () => {
    await enable();

    for (const n of [1, 2]) {
      await writeFile(join(layout.codexHome(n), 'auth.json'), '{}');
    }

    const pool = await t.services.runners.addPool({
      node: TEST_NODE_ID,
      kind: 'codex',
      name: 'codex',
      instances: 2,
    });
    const r = createReconciler(ctx, deps);

    await t.services.runners.setDesired(pool.id, { desired: 'running' });
    await r.tick();
    await waitUntil(
      () =>
        driver.running.has(codexUnit(1)) && driver.running.has(codexUnit(2)),
      { what: 'both servers' }
    );
    await t.services.runners.updatePool(pool.id, { instances: 1 });
    await r.tick();
    await waitUntil(() => !driver.running.has(codexUnit(2)), {
      what: 'instance 2 to stop',
    });
    await tickThroughReset(r, 2);

    assert.ok(driver.calls.includes(`stop ${codexUnit(2)}`));
    assert.ok(!driver.calls.includes(`start ${codexResetUnit(1)}`));
    await assertAccessible(join(layout.codexHome(2), 'auth.json'), false);
    await assertAccessible(join(layout.codexHome(1), 'auth.json'), true);
    await assertAccessible(join(layout.config(2), 'owner'), false);
    assert.ok(driver.running.has(codexUnit(1)));
  });

  it("resets a removed pool's instances even with no Codex pool left", async () => {
    await enable();
    await writeFile(join(layout.codexHome(1), 'auth.json'), '{}');
    const pool = await addPool();
    const r = createReconciler(ctx, deps);

    await r.tick();
    await t.services.runners.removePool(pool.id);
    await tickThroughReset(r, 1);

    await assertAccessible(join(layout.codexHome(1), 'auth.json'), false);
  });

  it('stops a pairing before a reset, and retries a reset that failed', async () => {
    await enable();
    const pool = await addPool();
    const r = createReconciler(ctx, deps);
    let failNext = true;
    const flaky = {
      ...deps,
      driver: {
        ...driver,
        show: async (/** @type {string[]} */ units) => {
          const states = await driver.show(units);

          for (const unit of units) {
            if (unit === codexPairUnit(1)) {
              states.set(unit, {
                activeState: driver.calls.includes(`stop ${unit}`)
                  ? 'inactive'
                  : 'active',
                subState: 'running',
                mainPid: 1,
                result: 'success',
              });
            }

            if (
              unit === codexResetUnit(1) &&
              failNext &&
              driver.calls.includes(`start ${unit}`) &&
              !driver.running.has(unit)
            ) {
              states.set(unit, {
                activeState: 'failed',
                subState: 'failed',
                mainPid: 0,
                result: 'exit-code',
              });
            }
          }

          return states;
        },
        resetFailed: async (/** @type {string} */ unit) => {
          failNext = false;
          await driver.resetFailed(unit);
        },
      },
    };
    const flakyR = createReconciler(ctx, flaky);

    await r.tick();
    await t.services.runners.removePool(pool.id);
    await flakyR.tick();
    assert.ok(driver.calls.includes(`stop ${codexPairUnit(1)}`));
    assert.ok(
      !driver.calls.includes(`start ${codexResetUnit(1)}`),
      'not while the pairing still runs'
    );
    await waitUntil(
      async () => {
        await flakyR.tick();

        const held = await isAccessible(join(layout.config(1), 'owner'));
        return !held;
      },
      { what: 'the reset to succeed on a retry' }
    );
    assert.ok(driver.calls.includes(`reset-failed ${codexResetUnit(1)}`));
    assert.equal(
      driver.calls.filter(call => call === `start ${codexResetUnit(1)}`).length,
      2
    );
  });

  it('reads the foreground status from the log and refuses to pair it', async () => {
    await enable();
    const pool = await addPool({ launch: 'foreground' });
    const r = createReconciler(ctx, deps);

    await signIn();

    await t.services.runners.setDesired(pool.id, { desired: 'running' });
    await r.tick();
    const startingSeen = await statusOf(pool.id);

    assert.equal(startingSeen.pool, 'starting');
    await waitUntil(
      async () => {
        const log = await readFile(layout.log(1), 'utf8');

        return log.includes('"status":"connected"');
      },
      { what: 'the status line' }
    );
    await r.tick();

    const seen = await statusOf(pool.id);

    assert.equal(seen.pool, 'running');
    assert.equal(seen.slot.connected, true);
    assert.equal(seen.slot.serverName, 'fake-host');

    const target = await codexTarget(ctx, deps, { pool: 'codex' });

    await assert.rejects(pairInstance(ctx, deps, target), /foreground/);
  });

  it('drains with SIGINT, and alerts once while down, then on recovery', async () => {
    await enable();
    const pool = await addPool();
    const r = createReconciler(ctx, deps);

    await signIn();

    await t.services.runners.setDesired(pool.id, { desired: 'running' });
    await r.tick();
    await waitUntil(() => driver.running.has(codexUnit(1)), {
      what: 'the server',
    });
    await t.services.runners.recordStatus(
      { ...pool, desired: 'running' },
      { state: 'down', busy: 0, downSince: t.clock.now() },
      []
    );
    t.clock.advance(200_000);
    await watchRunners(ctx);
    t.clock.advance(3_600_000);
    await watchRunners(ctx);

    let alerts = t.recorded.filter(event => event.type === 'alert');

    assert.deepEqual(
      alerts.map(event => event.data.kind),
      ['runner.down'],
      'Codex pools do not repeat the alert'
    );
    assert.doesNotMatch(String(alerts[0]?.data.text), /session\(s\)/);

    await r.tick();
    await watchRunners(ctx);
    alerts = t.recorded.filter(event => event.type === 'alert');
    assert.deepEqual(
      alerts.map(event => event.data.kind),
      ['runner.down', 'runner.recovered']
    );

    await t.services.runners.setDesired(pool.id, { desired: 'drained' });
    await r.tick();
    assert.ok(driver.calls.includes(`stop ${codexUnit(1)}`));
    await r.tick();
    const drainedSeen = await statusOf(pool.id);

    assert.equal(drainedSeen.pool, 'drained');
  });

  it('degrades a running instance Vespiary never signed in', async () => {
    await enable();
    await writeFile(join(layout.codexHome(1), 'auth.json'), '{}');
    const pool = await addPool();
    const r = createReconciler(ctx, deps);

    await t.services.runners.setDesired(pool.id, { desired: 'running' });
    await r.tick();
    await waitUntil(() => driver.running.has(codexUnit(1)), {
      what: 'the server',
    });
    await r.tick();

    const seen = await statusOf(pool.id);
    const stored = await t.services.runners.getPool(pool.id);

    assert.equal(seen.slot.state, 'degraded');
    assert.equal(seen.pool, 'degraded');
    assert.match(
      String(seen.slot.lastError),
      /^not signed in to ChatGPT through Vespiary: vespiary runners login codex\/1$/
    );
    assert.equal(typeof stored.status.downSince, 'number');
  });

  it('degrades a running instance whose login stops working, alerts once, and recovers', async () => {
    await enable();
    const pool = await addPool();
    const r = createReconciler(ctx, deps);

    await signIn();
    await t.services.runners.setDesired(pool.id, { desired: 'running' });
    await r.tick();
    await waitUntil(() => driver.running.has(codexUnit(1)), {
      what: 'the server',
    });
    await r.tick();

    const healthy = await statusOf(pool.id);

    assert.equal(healthy.pool, 'running');
    await appendFile(
      layout.log(1),
      'Error: remote control requires ChatGPT authentication; the token was revoked\n'
    );
    await r.tick();

    let seen = await statusOf(pool.id);

    assert.equal(seen.slot.state, 'degraded');
    assert.equal(seen.pool, 'degraded');
    t.clock.advance(200_000);
    await r.tick();
    await watchRunners(ctx);
    t.clock.advance(3_600_000);
    await r.tick();
    await watchRunners(ctx);

    let alerts = t.recorded.filter(event => event.type === 'alert');

    assert.deepEqual(
      alerts.map(event => event.data.kind),
      ['runner.down']
    );

    await t.services.runners.setDesired(pool.id, { restart: true });
    await r.tick();
    t.clock.advance(1000);
    await r.tick();
    seen = await statusOf(pool.id);
    assert.equal(seen.pool, 'running', 'a new start clears the old error');
    await watchRunners(ctx);
    alerts = t.recorded.filter(event => event.type === 'alert');
    assert.deepEqual(
      alerts.map(event => event.data.kind),
      ['runner.down', 'runner.recovered']
    );
  });

  it('needs an instance named when a pool has several', async () => {
    await enable();
    await t.services.runners.addPool({
      node: TEST_NODE_ID,
      kind: 'codex',
      name: 'codex',
      instances: 2,
    });

    await assert.rejects(
      codexTarget(ctx, deps, { pool: 'codex' }),
      /name one as codex\/<n>/
    );

    const target = await codexTarget(ctx, deps, { pool: 'codex', slot: 2 });

    assert.equal(target.slot.n, 2);
  });
});

describe('codex states', () => {
  const active = {
    activeState: 'active',
    subState: 'running',
    mainPid: 1,
    result: 'success',
  };
  const seen = {
    shouldRun: true,
    enabled: true,
    held: false,
    started: false,
    connected: null,
    launch: 'app-server',
    young: false,
    signedIn: true,
    authError: false,
  };

  it('trusts a running app-server, and waits for the foreground status', () => {
    assert.equal(instanceState(active, seen), 'running');
    assert.equal(
      instanceState(active, { ...seen, launch: 'foreground', young: true }),
      'starting'
    );
    assert.equal(
      instanceState(active, { ...seen, launch: 'foreground' }),
      'degraded'
    );
    assert.equal(
      instanceState({ ...active, activeState: 'inactive' }, seen),
      'down'
    );
    assert.equal(
      instanceState(active, { ...seen, shouldRun: false }),
      'stopping'
    );
    assert.equal(
      instanceState(
        { ...active, activeState: 'inactive' },
        { ...seen, shouldRun: false, enabled: false }
      ),
      'disabled'
    );
    assert.equal(
      instanceState(
        { ...active, activeState: 'inactive' },
        { ...seen, shouldRun: false, held: true }
      ),
      'disabled',
      'a drained instance does not take its pool down'
    );
    assert.equal(
      instanceState(
        { ...active, activeState: 'inactive' },
        { ...seen, shouldRun: false }
      ),
      'stopped'
    );
  });

  it('degrades a running server without a usable login', () => {
    assert.equal(
      instanceState(active, { ...seen, signedIn: false }),
      'degraded',
      'never signed in through Vespiary'
    );
    assert.equal(
      instanceState(active, { ...seen, authError: true }),
      'degraded',
      'its login expired or was revoked'
    );
    assert.equal(
      instanceState(active, { ...seen, signedIn: false, started: true }),
      'starting'
    );
    assert.equal(isAuthError(null), false);
    assert.equal(
      isAuthError(
        'Error: remote control requires ChatGPT authentication; API key auth is not supported'
      ),
      true
    );
    assert.equal(isAuthError('Error: failed to bind the socket'), false);
  });

  it('runs a pool when every instance it should run does', () => {
    const pool = /** @type {any} */ ({ desired: 'running' });

    assert.equal(
      codexPoolState(pool, { states: ['running', 'running'], enabled: true }),
      'running'
    );
    assert.equal(
      codexPoolState(pool, { states: ['running', 'down'], enabled: true }),
      'degraded'
    );
    assert.equal(
      codexPoolState(pool, { states: ['down'], enabled: true }),
      'down'
    );
    assert.equal(
      codexPoolState(pool, { states: ['stopped'], enabled: false }),
      'disabled'
    );
    assert.equal(
      codexPoolState(
        /** @type {any} */ ({ desired: 'stopped' }),
        {
          states: ['stopped'],
          enabled: false,
        }
      ),
      'stopped',
      'a stopped pool can be removed with the setting off'
    );
  });
});
