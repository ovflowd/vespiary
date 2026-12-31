import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createLogger } from '#core/logger.mjs';
import { cleanupRunner } from '#runners/__tests__/cleanup.mjs';
import { TEST_NODE_ID } from '#test/constants.mjs';
import { createFakeDriver } from '#test/runner-driver.mjs';
import { createTestServices } from '#test/services.mjs';

import { poolState } from '../claude/status.mjs';
import { createRunnerFiles } from '../files.mjs';
import { createGithubHost } from '../github/host.mjs';
import { installManifest, installOptions } from '../install-options.mjs';
import { orchestratorUnit, runnerLayout, slotUnit } from '../manifest.mjs';
import { createReconciler } from '../reconciler.mjs';
import { watchRunners } from '../watch.mjs';

/** @import {RunnerPool} from '../types.d.ts' */
/** @import { TestServices } from '#test/types.d.ts' */

describe('runner reconciler', () => {
  /** @type {TestServices} */
  let t;
  /** @type {string} */
  let dir;
  /** @type {ReturnType<typeof createFakeDriver>} */
  let driver;
  /** @type {ReturnType<typeof installManifest>} */
  let manifest;
  /** @type {any} */
  let ctx;
  /** @type {string} */
  let stateFile;
  /** @type {ReturnType<typeof installManifest> | null} */
  let installed;
  let state = '';

  beforeEach(async () => {
    t = await createTestServices();
    dir = await mkdtemp(join(tmpdir(), 'vespiary-runners-'));
    stateFile = join(dir, 'state.json');
    await t.services.nodes.register({
      id: TEST_NODE_ID,
      name: 'test',
      role: 'standalone',
      version: '0.0.0',
    });
    // The fake driver serves each unit on a port the kernel picks and probes
    // it for the unit's port here, so nothing binds these.
    manifest = installManifest(
      installOptions({
        instances: 2,
        root: join(dir, 'root'),
        vespiaryHome: join(dir, 'home'),
      })
    );
    installed = manifest;
    const ports = {
      [orchestratorUnit('claude')]: manifest.orchestrator?.healthPort ?? 0,
      [slotUnit(1)]: manifest.slots[0]?.healthPort ?? 0,
      [slotUnit(2)]: manifest.slots[1]?.healthPort ?? 0,
    };
    driver = createFakeDriver({ ports, env: { FAKE_RUNNER_STATE: stateFile } });
    ctx = {
      services: t.services,
      nodeId: TEST_NODE_ID,
      log: createLogger({ level: 'silent' }),
      clock: t.clock,
      events: t.events,
      url: () => 'http://127.0.0.1:7700',
      isLeader: () => true,
    };
  });

  afterEach(() => cleanupRunner(driver, t, dir));

  /**
   * A reconciler over the fake driver and real files.
   *
   * @returns {ReturnType<typeof createReconciler>} The reconciler
   */
  const reconciler = () =>
    createReconciler(ctx, {
      driver,
      probe: port => driver.probe(port, 500),
      files: createRunnerFiles(),
      readManifest: async () => installed,
      readCodexManifest: async () => null,
      github: { fetch, apiUrl: 'http://127.0.0.1:9', now: () => 0 },
      host: createGithubHost(),
    });

  /**
   * A pool's observed state.
   *
   * @param {string} id - The pool
   * @returns {Promise<string>} The state
   */
  const stateOf = async id => {
    const pool = await t.services.runners.getPool(id);
    return pool.status.state;
  };

  /**
   * Adds the test pool.
   *
   * @returns {Promise<RunnerPool>} The pool
   */
  const addPool = () =>
    t.services.runners.addPool({
      node: TEST_NODE_ID,
      kind: 'claude',
      name: 'test',
      instances: 2,
      secret: 'environment-secret-value',
    });

  it('writes the secret only for the orchestrator, and flags, slots and MCP tokens for slots', async () => {
    const pool = await addPool();
    const layout = runnerLayout(manifest);

    await reconciler().tick();

    const secret = await readFile(layout.secretFile('claude'), 'utf8');
    assert.equal(secret, 'environment-secret-value');
    const info = await stat(layout.secretFile('claude'));
    assert.equal(info.mode & 0o777, 0o600);

    const env = await readFile(
      join(layout.orchestratorDir, 'claude.env'),
      'utf8'
    );
    assert.match(env, /--hooks-dir \S+\/hooks/);
    assert.match(env, /--health-host 127\.0\.0\.1/);
    assert.doesNotMatch(env, /environment-secret-value/);

    const slotEnv = await readFile(
      join(layout.slotConfig(1), 'runner.env'),
      'utf8'
    );
    assert.match(slotEnv, /--capacity 1/);
    assert.match(slotEnv, /--client-label test/);
    assert.doesNotMatch(slotEnv, /environment-secret-value/);

    const claudeText = await readFile(
      join(layout.slotConfig(1), '.claude.json'),
      'utf8'
    );
    const claude = JSON.parse(claudeText);
    const header = claude.mcpServers.vespiary.headers.Authorization;
    const verified = await t.services.tokens.verify(header.slice(7));
    assert.equal(verified?.role, 'runner');
    assert.equal(verified?.scope, `runner:${pool.id}/1`);

    const slots = await readFile(layout.slotsFile, 'utf8');
    assert.equal(slots, '', 'a stopped pool offers no slot to the hook');
    const stored = await t.services.runners.getPool(pool.id);
    assert.equal(stored.status.state, 'stopped');
    assert.deepEqual(driver.calls, []);
  });

  it('starts, serves, drains and stops a pool, ending sessions only on stop', async () => {
    const pool = await addPool();
    const layout = runnerLayout(manifest);
    const r = reconciler();

    await t.services.runners.setDesired(pool.id, { desired: 'running' });
    await r.tick();
    assert.deepEqual(driver.calls, [`start ${orchestratorUnit('claude')}`]);
    state = await stateOf(pool.id);
    assert.equal(state, 'starting');
    const offered = await readFile(layout.slotsFile, 'utf8');
    assert.equal(offered, '1\n2\n');

    await r.tick();
    state = await stateOf(pool.id);
    assert.equal(state, 'running');

    // The hook starts slot 1 for a session.
    await writeFile(stateFile, JSON.stringify({ active_sessions: 1 }));
    await driver.start(slotUnit(1));
    await r.tick();
    let current = await t.services.runners.getPool(pool.id);
    assert.equal(current.status.busy, 1);
    const slots = await t.services.runners.listSlots(pool.id);
    assert.equal(slots[0]?.status.state, 'busy');
    assert.equal(slots[1]?.status.state, 'idle');

    await t.services.runners.setDesired(pool.id, { desired: 'drained' });
    await r.tick();
    assert.ok(driver.calls.includes(`stop ${orchestratorUnit('claude')}`));
    assert.ok(!driver.calls.includes(`stop ${slotUnit(1)}`));
    const none = await readFile(layout.slotsFile, 'utf8');
    assert.equal(none, '');
    await r.tick();
    current = await t.services.runners.getPool(pool.id);
    assert.equal(current.status.state, 'draining');

    await t.services.runners.setDesired(pool.id, { desired: 'stopped' });
    await r.tick();
    assert.ok(driver.calls.includes(`stop ${slotUnit(1)}`));
    await r.tick();
    current = await t.services.runners.getPool(pool.id);
    assert.equal(current.status.state, 'stopped');
  });

  it('reconciles the other pools when one is of a kind this Vespiary does not know', async () => {
    const pool = await addPool();
    const future = await t.services.runners.addPool({
      node: TEST_NODE_ID,
      kind: 'github',
      name: 'future',
      instances: 1,
      options: { scope: 'org:acme' },
    });
    // As a newer member of the cluster would have stored it.
    await t.store.run('UPDATE runner_pools SET kind = ? WHERE id = ?', [
      'future',
      future.id,
    ]);
    await t.services.runners.setDesired(pool.id, { desired: 'running' });
    /** @type {unknown[]} */
    const warnings = [];
    const log = /** @type {any} */ ({
      child: () => log,
      debug() {},
      info() {},
      warn: (/** @type {unknown[]} */ ...args) => warnings.push(args),
      error() {},
    });
    ctx = { ...ctx, log };
    const r = reconciler();

    await r.tick();
    await r.tick();

    assert.deepEqual(driver.calls, [`start ${orchestratorUnit('claude')}`]);
    const pools = await t.services.runners.listPools();
    assert.equal(pools.find(item => item.name === 'future')?.kind, 'future');
    assert.deepEqual(warnings, [], 'skipped quietly, not warned every tick');
  });

  it('leaves a failed orchestrator alone until an admin restarts it', async () => {
    const pool = await addPool();
    const r = reconciler();

    await t.services.runners.setDesired(pool.id, { desired: 'running' });
    await r.tick();
    await driver.fail(orchestratorUnit('claude'));
    driver.calls.length = 0;
    await r.tick();
    assert.deepEqual(driver.calls, []);
    state = await stateOf(pool.id);
    assert.equal(state, 'failed');

    await t.services.runners.setDesired(pool.id, { restart: true });
    await r.tick();
    assert.deepEqual(driver.calls, [
      `reset-failed ${orchestratorUnit('claude')}`,
      `start ${orchestratorUnit('claude')}`,
    ]);
  });

  it('reports a pool on a node without the install, and takes MCP away when disabled', async () => {
    const pool = await addPool();
    const layout = runnerLayout(manifest);
    const r = reconciler();

    await r.tick();
    const token = join(layout.slotConfig(1), '.claude.json');
    await stat(token);
    await t.services.runners.updatePool(pool.id, { mcp: false });
    await r.tick();
    await assert.rejects(stat(token), /ENOENT/);
    const tokens = await t.services.tokens.list();
    assert.equal(
      tokens.filter(item => item.role === 'runner').length,
      0,
      'the slots tokens are revoked'
    );

    installed = null;
    await r.tick();
    state = await stateOf(pool.id);
    assert.equal(state, 'not-installed');
  });

  it('alerts once a running pool stays down, and when it is back', async () => {
    const pool = await addPool();

    await t.services.runners.setDesired(pool.id, { desired: 'running' });
    await t.services.runners.recordStatus(
      { ...pool, desired: 'running' },
      { state: 'down', busy: 0, downSince: t.clock.now() },
      []
    );
    await watchRunners(ctx);
    let alerts = t.recorded.filter(event => event.type === 'alert');
    assert.equal(alerts.length, 0, 'not before downAfterSec');

    t.clock.advance(200_000);
    await watchRunners(ctx);
    await watchRunners(ctx);
    alerts = t.recorded.filter(event => event.type === 'alert');
    assert.deepEqual(
      alerts.map(event => event.data.kind),
      ['runner.down']
    );

    await t.services.runners.recordStatus(
      { ...pool, desired: 'running' },
      { state: 'blocked', busy: 0, downSince: t.clock.now() - 200_000 },
      []
    );
    await watchRunners(ctx);
    alerts = t.recorded.filter(event => event.type === 'alert');
    assert.deepEqual(
      alerts.map(event => event.data.kind),
      ['runner.down']
    );

    await t.services.runners.recordStatus(
      { ...pool, desired: 'running' },
      { state: 'running', busy: 0 },
      []
    );
    await watchRunners(ctx);
    alerts = t.recorded.filter(event => event.type === 'alert');
    assert.deepEqual(
      alerts.map(event => event.data.kind),
      ['runner.down', 'runner.recovered']
    );
  });
});

/**
 * @param {string} state
 * @returns {{ activeState: string;
 * subState: string;
 * mainPid: number;
 * result: string;
 * }}
 */
const unit = state => ({
  activeState: state,
  subState: '',
  mainPid: 0,
  result: 'success',
});
/**
 * @param {string} desired
 * @returns {RunnerPool}
 */
const pool = desired => /** @type {any} */ ({ desired });

describe('poolState', () => {
  const seen = {
    healthy: true,
    connected: true,
    busy: 0,
    starting: false,
  };

  it('names each state', () => {
    assert.equal(
      poolState(pool('running'), { ...seen, unit: unit('active') }),
      'running'
    );
    assert.equal(
      poolState(pool('running'), {
        ...seen,
        connected: false,
        unit: unit('active'),
      }),
      'degraded'
    );
    assert.equal(
      poolState(pool('running'), {
        ...seen,
        healthy: false,
        unit: unit('active'),
      }),
      'down'
    );
    assert.equal(
      poolState(pool('drained'), { ...seen, busy: 1, unit: unit('inactive') }),
      'draining'
    );
    assert.equal(
      poolState(pool('stopped'), { ...seen, unit: unit('inactive') }),
      'stopped'
    );
    assert.equal(
      poolState(pool('running'), { ...seen, unit: unit('failed') }),
      'failed'
    );
  });
});
