import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

import { createLogger } from '#core/logger.mjs';
import { cleanupRunner } from '#runners/__tests__/cleanup.mjs';
import { TEST_NODE_ID } from '#test/constants.mjs';
import { holdAfter } from '#test/hold-after.mjs';
import { createFakeDriver } from '#test/runner-driver.mjs';
import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { createRunnerFiles } from '../files.mjs';
import { createGithubHost } from '../github/host.mjs';
import { installManifest, installOptions } from '../install-options.mjs';
import { orchestratorUnit, runnerLayout, slotUnit } from '../manifest.mjs';
import { createReconciler } from '../reconciler.mjs';
import { removePoolAndTokens } from '../remove.mjs';

/** @import { TestContext } from 'node:test' */
/** @import { TestServices } from '#test/types.d.ts' */
/** @import { StoreDriver } from '#store/types.d.ts' */

/**
 * @param {TestContext} context - The test
 * @param {StoreDriver} driverName - The store
 * @returns {Promise<any>} A node with an install and a stopped pool
 */
const setup = async (context, driverName) => {
  const t = await createTestServices({ driver: driverName });
  const dir = await mkdtemp(join(tmpdir(), 'vespiary-runners-'));
  await t.services.nodes.register({
    id: TEST_NODE_ID,
    name: 'test',
    role: 'standalone',
    version: '0.0.0',
  });
  const manifest = installManifest(
    installOptions({
      instances: 1,
      root: join(dir, 'root'),
      vespiaryHome: join(dir, 'home'),
    })
  );
  const driver = createFakeDriver({
    ports: {
      [orchestratorUnit('claude')]: manifest.orchestrator?.healthPort ?? 0,
      [slotUnit(1)]: manifest.slots[0]?.healthPort ?? 0,
    },
    env: { FAKE_RUNNER_STATE: join(dir, 'state.json') },
  });
  context.after(() => cleanupRunner(driver, t, dir));
  const { tick } = createReconciler(
    /** @type {any} */ ({
      services: t.services,
      nodeId: TEST_NODE_ID,
      log: createLogger({ level: 'silent' }),
      clock: t.clock,
      events: t.events,
      url: () => 'http://127.0.0.1:7700',
      isLeader: () => true,
    }),
    {
      driver,
      probe: port => driver.probe(port, 500),
      files: createRunnerFiles(),
      readManifest: async () => manifest,
      readCodexManifest: async () => null,
      github: { fetch, apiUrl: 'http://127.0.0.1:9', now: () => 0 },
      host: createGithubHost(),
    }
  );
  const pool = await t.services.runners.addPool({
    node: TEST_NODE_ID,
    kind: 'claude',
    name: 'test',
    instances: 1,
    secret: 'environment-secret-value',
  });

  return { t, manifest, driver, tick, pool };
};

/**
 * @param {TestServices} t - The services
 * @param {string} id - The pool
 * @returns {Promise<void>}
 */
const remove = ({ services }, id) =>
  services.kv.transaction(() =>
    removePoolAndTokens(services, id, { deleteSecret: true })
  );

/**
 * @param {string} sql - A statement
 * @returns {boolean} Whether it reads a pool
 */
const readsPool = sql => sql.startsWith('SELECT * FROM runner_pools WHERE');

for (const driverName of DRIVERS) {
  it(`keeps a pool that a look at it is starting (${driverName})`, async context => {
    const { t, driver, tick, pool } = await setup(context, driverName);
    const { runners } = t.services;
    await tick();
    const seen = await runners.getPool(pool.id);
    assert.equal(seen.status.state, 'stopped');
    await runners.setDesired(pool.id, { desired: 'running' });
    // systemctl takes its time; an owner stops the pool and deletes it.
    const { show } = driver;
    /** @type {unknown} */
    let refused;
    context.mock.method(
      driver,
      'show',
      async (/** @type {Parameters<typeof show>} */ ...args) => {
        const states = await show(...args);
        if (refused === undefined) {
          await runners.setDesired(pool.id, { desired: 'stopped' });
          const [removal] = await Promise.allSettled([remove(t, pool.id)]);
          refused = removal.status === 'rejected' && removal.reason.code;
        }
        return states;
      }
    );

    await tick();
    assert.equal(refused, 'E_CONFLICT');
    await tick();
    await tick();
    const units = await driver.show([orchestratorUnit('claude')]);
    assert.equal(
      units.get(orchestratorUnit('claude'))?.activeState,
      'inactive'
    );
    await remove(t, pool.id);
    const pools = await runners.listPools();
    assert.deepEqual(pools, []);
  });

  it(`does not take a look from before the start for a stopped pool (${driverName})`, async context => {
    const { t, tick, pool } = await setup(context, driverName);
    const { runners } = t.services;
    await tick();
    const before = await runners.getPool(pool.id);
    await runners.setDesired(pool.id, { desired: 'running' });
    await runners.recordStatus(before, { state: 'stopped', busy: 0 }, []);
    await runners.setDesired(pool.id, { desired: 'stopped' });
    await assert.rejects(remove(t, pool.id), { code: 'E_CONFLICT' });
    await tick();
    await remove(t, pool.id);
  });

  it(`says what to look at when the node cannot look (${driverName})`, async context => {
    const { t, driver, tick, pool } = await setup(context, driverName);
    const { runners } = t.services;
    await tick();
    const failing = context.mock.method(driver, 'show', async () => {
      throw new Error('systemctl failed');
    });
    await runners.setDesired(pool.id, { desired: 'running' });
    await runners.setDesired(pool.id, { desired: 'stopped' });
    await tick();
    await assert.rejects(remove(t, pool.id), {
      code: 'E_CONFLICT',
      message: /runner reconcile failed/,
    });
    failing.mock.restore();
    await tick();
    await remove(t, pool.id);
    const pools = await runners.listPools();
    assert.deepEqual(pools, []);
  });

  it(`removes a pool that was started once its node is gone (${driverName})`, async context => {
    const { t, tick, pool } = await setup(context, driverName);
    const { nodes, runners } = t.services;
    await tick();
    await runners.setDesired(pool.id, { desired: 'running' });
    // A look from before the start, the last one of this node.
    await runners.recordStatus(pool, { state: 'stopped', busy: 0 }, []);
    await runners.setDesired(pool.id, { desired: 'stopped' });
    await assert.rejects(remove(t, pool.id), {
      code: 'E_CONFLICT',
      message: /remove the node first/,
    });
    await nodes.remove(TEST_NODE_ID, { by: 'test' });
    await remove(t, pool.id);
    const pools = await runners.listPools();
    assert.deepEqual(pools, []);
  });

  it(`does not remove a pool that is started meanwhile (${driverName})`, async context => {
    const { t, tick, pool } = await setup(context, driverName);
    const { runners } = t.services;
    await tick();
    const started = holdAfter(context, t.store, readsPool, () =>
      runners.setDesired(pool.id, { desired: 'running' })
    );
    await remove(t, pool.id);
    const { status } = await started;
    assert.equal(status, 'rejected');
  });

  it(`does not remove a pool that a look just found running (${driverName})`, async context => {
    const { t, tick, pool } = await setup(context, driverName);
    const { runners } = t.services;
    await tick();
    const removed = holdAfter(context, t.store, readsPool, () =>
      remove(t, pool.id)
    );
    await runners.recordStatus(
      { ...pool, desired: 'running' },
      { state: 'running', busy: 1 },
      []
    );
    const { status } = await removed;
    assert.equal(status, 'rejected');
  });

  it(`keeps what a look saw while the pool is started (${driverName})`, async context => {
    const { t, tick, pool } = await setup(context, driverName);
    const { runners } = t.services;
    await tick();
    const looked = holdAfter(
      context,
      t.store,
      sql => readsPool(sql) && t.store.inTx(),
      () => runners.recordStatus(pool, { state: 'stopped', busy: 2 }, [])
    );
    await runners.setDesired(pool.id, { desired: 'running' });
    await looked;
    const { status } = await runners.getPool(pool.id);
    assert.equal(status.busy, 2);
  });

  it(`gives a removed pool no token (${driverName})`, async context => {
    const { t, manifest, tick, pool } = await setup(context, driverName);
    const removed = holdAfter(
      context,
      t.store,
      sql => sql.includes('FROM secrets'),
      () => remove(t, pool.id)
    );

    await tick();
    const { status } = await removed;
    assert.equal(status, 'fulfilled');
    const live = await t.services.tokens.list();
    assert.deepEqual(
      live.filter((/** @type {any} */ { role }) => role === 'runner'),
      []
    );
    const config = await readFile(
      join(runnerLayout(manifest).slotConfig(1), '.claude.json'),
      'utf8'
    );
    const [, bearer] = /Bearer ([^"]+)/.exec(config) ?? [];
    const verified = await t.services.tokens.verify(bearer);
    assert.equal(verified, null);
  });
}
