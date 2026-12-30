import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { createClusterModule } from '#cluster/index.mjs';
import { assertProtocol, smokeLease } from '#cluster/lease-routes.mjs';
import { createRemoteQueueClient } from '#cluster/remote-queue.mjs';
import { updatesSchema } from '#config/sections/updates.mjs';
import { VERSION } from '#core/version.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { createTestServices } from '#test/services.mjs';

import { createUpdatesModule } from '../../index.mjs';
import { activatePackage } from '../../package-release.mjs';
import { parseRequest, HELPER_PROTOCOL } from '../../system-helper.mjs';
import {
  control,
  exchange,
  guardRollout,
  rolloutTick,
  withinWindow,
} from '../index.mjs';

/** @import { TestServices } from '#test/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Control, Plan } from '../plan.mjs' */

const first = 'n_aaaaaaaaaa';
const second = 'n_bbbbbbbbbb';
const worker = { channel: /** @type {const} */ ('docker'), version: '0.0.9' };

/**
 * Two out-of-date nodes register in reverse order.
 *
 * @returns {Promise<TestServices & {ctx: ModuleContext, act: (action:
 * Control['action']) => Promise<Plan>, tick: () => Promise<void>, begin: () =>
 * Promise<void>}>}
 */
const fixture = async (members = false) => {
  const test = await createTestServices();
  const ctx = /** @type {any} */ ({
    ...test,
    config: { cluster: { mode: members ? 'member' : 'standalone' } },
    isLeader: () => true,
  });
  await test.services.nodes.register({
    id: test.nodeId,
    name: 'primary',
    role: members ? 'member' : 'standalone',
    version: VERSION,
  });
  if (members) {
    await test.services.nodes.register({
      id: 'n_cccccccccc',
      name: 'other member',
      role: 'member',
      version: VERSION,
    });
  }
  for (const id of [second, first]) {
    await test.services.nodes.register({
      id,
      name: id,
      role: 'satellite',
      version: worker.version,
    });
    await exchange(ctx, id, worker);
  }
  /**
   * @param {Control['action']} action - Input
   * @returns {Promise<Plan>}
   */
  const act = action => control(ctx, { action }, 'owner');
  /**
   * Runs one primary interval with a healthy local daemon.
   *
   * @returns {Promise<void>}
   */
  const tick = () =>
    rolloutTick(ctx, async (_, task) => ({
      ...worker,
      version: VERSION,
      id: /** @type {any} */ (task).id,
      state: 'healthy',
    }));
  /** Starts and reaches the first drain. */
  const begin = async () => {
    await act('start');
    await tick();
    await tick();
    await tick();
  };
  return {
    ...test,
    ctx,
    act,
    tick,
    begin,
    [Symbol.asyncDispose]: test.cleanup,
  };
};

it('checks primary first and admits only one command across pause and resume', async () => {
  await using f = await fixture();
  const plan = await f.act('preview');
  assert.deepEqual(
    plan.nodes.map(row => row.id),
    [f.nodeId, first, second]
  );
  await f.begin();
  await assert.rejects(guardRollout(f.ctx, first), /in progress/);
  await f.act('pause');
  await f.tick();
  const paused = await exchange(f.ctx, first, worker);
  assert.equal(paused, undefined);
  await f.act('resume');
  await f.tick();
  for (const id of [first, second]) {
    const task = await exchange(f.ctx, id, worker);
    assert.ok(task);
    const other = await exchange(f.ctx, id === first ? second : first, worker);
    assert.equal(other, undefined);
    await exchange(f.ctx, id, {
      ...worker,
      id: task.id,
      state: 'healthy',
      version: VERSION,
    });
    await f.tick();
    const node = await f.services.nodes.get(id);
    assert.equal(node.draining, false);
    await f.tick();
    await f.tick();
  }
  const end = await f.act('status');
  assert.equal(end.status, 'complete');
});

it('tells open pages about each step and a new update channel, not about a look at the plan', async () => {
  await using f = await fixture();
  /**
   * Counts the signals since the last call.
   *
   * @returns {number} The signals counted since the last call.
   */
  const signals = () => {
    const { length } = f
      .eventsOf('data.changed')
      .filter(({ data }) => data.area === 'updates');
    f.recorded.length = 0;
    return length;
  };
  assert.equal(signals(), 2, 'the channel of each satellite');
  await exchange(f.ctx, first, worker);
  assert.equal(signals(), 0, 'the same channel');
  await f.act('start');
  assert.equal(signals(), 1);
  await f.tick();
  assert.ok(signals() > 0, 'the primary is checked');
  await f.act('status');
  await f.act('preview');
  assert.equal(signals(), 0);
});

it('bounds draining and cancels without installing', async () => {
  for (const cancel of [true, false]) {
    await using f = await fixture();
    await f.begin();
    if (cancel) {
      await f.act('cancel');
    }
    f.clock.advance(16 * 60000);
    await f.services.nodes.heartbeat(first);
    await f.tick();
    const end = await f.act('status');
    assert.equal(end.status, cancel ? 'cancelled' : 'failed');
    assert.equal(end.nodes[2]?.state, 'waiting');
    const node = await f.services.nodes.get(first);
    assert.equal(node.draining, false);
  }
});

/**
 * Drives drain and reports the new version against the leased attempt.
 * @param {Awaited<ReturnType<typeof fixture>>} f - Rollout fixture
 * @param {string} node - Satellite reporting success
 */
const reportHealthyAfterDrain = async (f, node) => {
  for (let round = 0; round < 4; round += 1) {
    await f.tick();
  }
  const task = await exchange(f.ctx, node, worker);
  assert.ok(task);
  await exchange(f.ctx, node, {
    ...worker,
    id: task.id,
    state: 'healthy',
    version: VERSION,
  });
};

it('skips a satellite that is offline and updates it once it is back', async () => {
  await using f = await fixture();
  f.clock.advance(2 * 60000);
  await f.services.nodes.heartbeat(second);
  await f.services.settings.update('updates', {
    cluster: { auto: 'after-primary', window: '23:30-01:00' },
  });
  await f.tick();
  const plan = await f.act('status');
  assert.deepEqual(
    plan.nodes.map(row => row.state),
    ['waiting', 'offline', 'waiting']
  );
  assert.deepEqual(plan.nodes[1]?.steps, []);

  await reportHealthyAfterDrain(f, second);
  await f.services.nodes.register({
    id: second,
    name: second,
    role: 'satellite',
    version: VERSION,
  });
  for (let round = 0; round < 3; round += 1) {
    await f.tick();
  }
  const end = await f.act('status');
  assert.equal(end.status, 'complete', 'no new plan while it is away');
  const away = await f.services.nodes.get(first);
  assert.equal(away.draining, false);

  await f.services.nodes.heartbeat(first);
  await f.tick();
  const next = await f.act('status');
  assert.deepEqual(
    next.nodes.map(row => row.state),
    ['waiting', 'waiting', 'current']
  );
});

it('leaves a satellite with an old Node.js alone, says why and updates the others', async () => {
  await using f = await fixture();
  /**
   * Reports the Node.js of the first satellite.
   *
   * @param {string} installed - Its version
   * @returns {Promise<void>}
   */
  const report = installed =>
    f.services.kv.set('updates', `report:${first}`, {
      items: [{ id: 'system:node', installed }],
    });
  await report('24.24.0-1nodesource1');
  await assert.rejects(
    control(f.ctx, { action: 'start', node: first }, 'owner'),
    /n_aaaaaaaaaa cannot update\. It runs Node\.js 24\.24\.0-1nodesource1\. Move it to Node\.js 26\.13 or later/
  );
  await f.services.settings.update('updates', {
    cluster: { auto: 'after-primary', window: '00:00-00:00' },
  });
  await f.tick();
  const plan = await f.act('status');
  assert.deepEqual(
    plan.nodes.map(row => row.state),
    ['waiting', 'blocked', 'waiting']
  );
  assert.deepEqual(plan.nodes[1]?.steps, []);

  await reportHealthyAfterDrain(f, second);
  await f.services.nodes.register({
    id: second,
    name: second,
    role: 'satellite',
    version: VERSION,
  });
  for (let round = 0; round < 4; round += 1) {
    await f.tick();
  }
  const end = await f.act('status');
  assert.equal(end.status, 'complete', 'no new plan for it alone');
  const old = await f.services.nodes.get(first);
  assert.equal(old.draining, false);

  await report('26.13.0');
  await f.tick();
  const next = await f.act('status');
  assert.deepEqual(
    next.nodes.map(row => row.state),
    ['waiting', 'waiting', 'current']
  );
});

it('skips a satellite that goes to sleep during the plan', async () => {
  for (const state of ['waiting', 'draining']) {
    await using f = await fixture();
    if (state === 'waiting') {
      await f.act('start');
      await f.tick();
      await f.tick();
    } else {
      await f.begin();
    }
    // The satellites of a primary that just restarted look the same.
    f.clock.advance(2 * 60000);
    await f.tick();
    const asleep = await f.act('status');
    assert.equal(asleep.nodes[1]?.state, state);
    f.clock.advance(14 * 60000);
    await f.services.nodes.heartbeat(second);
    await f.tick();
    await f.tick();
    const next = await f.act('status');
    assert.equal(next.status, 'running');
    assert.deepEqual(
      next.nodes.map(row => row.state),
      ['healthy', 'offline', 'draining']
    );
    const node = await f.services.nodes.get(first);
    assert.equal(node.draining, false);
  }
});

it('waits for a satellite that reports again after the primary restarted', async () => {
  await using f = await fixture();
  await f.act('start');
  await f.tick();
  await f.tick();
  f.clock.advance(2 * 60000);
  await f.tick();
  await f.services.nodes.heartbeat(first);
  await f.tick();
  const plan = await f.act('status');
  assert.equal(plan.nodes[1]?.state, 'draining');
});

it('never skips the primary, even when its own heartbeat is late', async () => {
  await using f = await fixture();
  await f.services.kv.set('updates', `report:${f.nodeId}`, {
    items: [{ id: 'vespiary', latest: '999.0.0' }],
  });
  const plan = await f.act('preview');
  Object.assign(plan.nodes[0] ?? {}, { channel: 'docker', state: 'waiting' });
  await f.services.kv.set('updates', 'rollout', { ...plan, status: 'running' });
  await f.tick();
  f.clock.advance(16 * 60000);
  await f.tick();
  const end = await f.act('status');
  assert.equal(end.status, 'failed');
  assert.equal(end.nodes[0]?.state, 'timeout');
});

it('refuses to start an update for one satellite that is offline', async () => {
  await using f = await fixture();
  f.clock.advance(2 * 60000);
  const start = () => control(f.ctx, { action: 'start', node: first }, 'owner');
  await assert.rejects(start, { code: 'E_CONFLICT', message: /is offline/ });
  await f.services.nodes.heartbeat(first);
  const plan = await start();
  assert.equal(plan.status, 'running');
});

it('halts on failed health and only restores a verified rollback', async () => {
  for (const state of /** @type {const} */ (['rolled-back', 'failed'])) {
    await using f = await fixture();
    await f.begin();
    await f.tick();
    const task = await exchange(f.ctx, first, worker);
    assert.ok(task);
    await exchange(f.ctx, first, {
      ...worker,
      id: task.id,
      state,
      detail: 'doctor failed',
    });
    await f.tick();
    await f.tick();
    const end = await f.act('status');
    assert.equal(end.status, 'failed');
    assert.equal(end.nodes[2]?.state, 'waiting');
    const node = await f.services.nodes.get(first);
    assert.equal(node.draining, state === 'failed');
  }
});

it('allows older compatible workers, rejects protocol skew and fences a smoke lease', async () => {
  assertProtocol();
  assertProtocol(1);
  assert.throws(() => assertProtocol(2), /Incompatible lease protocol/);
  await using f = await fixture();
  await smokeLease(f.ctx, first);
  await smokeLease(f.ctx, first);
});

it('uses an opt-in UTC window across midnight and skips template nodes', async () => {
  await using f = await fixture();
  const window = '23:30-01:00';
  assert.equal(withinWindow(window, f.clock.now()), true);
  assert.equal(withinWindow(window, f.clock.now() + 3600000), false);
  assert.equal(
    updatesSchema.safeParse({ cluster: { window: '25:00-20:00' } }).success,
    false
  );
  await f.tick();
  const initial = await f.act('status');
  assert.equal(initial.status, 'preview');
  await exchange(f.ctx, first, { ...worker, channel: 'coder' });
  await f.services.settings.update('updates', {
    cluster: { auto: 'after-primary', window },
  });
  await f.tick();
  const plan = await f.act('status');
  assert.equal(plan.status, 'running');
  assert.equal(plan.nodes[1]?.state, 'template');
});

it('only accepts exact package versions at the helper boundary', () => {
  const request = {
    id: 'release',
    version: HELPER_PROTOCOL,
    vespiary: VERSION,
  };
  assert.deepEqual(parseRequest(JSON.stringify(request)), {
    id: 'release',
    vespiary: VERSION,
  });
  assert.throws(() =>
    parseRequest(JSON.stringify({ ...request, vespiary: '../bad' }))
  );
});

it('restores the previous package and refreshes units again on watchdog failure', async () => {
  await using f = await fixture();
  const root = join(f.paths.home, 'current');
  const staged = join(f.paths.home, 'next');
  const previous = join(f.paths.home, 'previous');
  await mkdir(root);
  await mkdir(staged);
  await writeFile(join(root, 'version'), 'old');
  await writeFile(join(staged, 'version'), 'new');
  /** @type {string[]} */
  const starts = [];
  const result = await activatePackage(
    { root, staged, previous },
    async () => {
      const version = await readFile(join(root, 'version'), 'utf8');
      starts.push(version);
    },
    async () => {
      throw new Error('health timeout');
    }
  );
  assert.match(result ?? '', /health timeout/);
  assert.deepEqual(starts, ['new', 'old']);
});

it('binds rollout controls to admins and rejects incompatible leases on the wire', async () => {
  await using primary = await startTestDaemon({
    modules: [
      createClusterModule(),
      createUpdatesModule({ scanIntervalMs: 0 }),
    ],
  });
  const { token } = await primary.services.tokens.create({
    label: 'worker',
    role: 'node',
  });
  const client = createRemoteQueueClient({ primaryUrl: primary.url, token });
  await client.join({
    nodeId: first,
    name: 'old',
    labels: [],
    capacity: 1,
    version: worker.version,
  });
  const denied = await primary.httpFetch('/api/v1/updates/cluster', {
    token,
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'start' }),
  });
  assert.equal(denied.status, 403);
  const incompatible = await primary.httpFetch('/api/v1/cluster/lease', {
    token,
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ protocol: 2 }),
  });
  assert.equal(incompatible.status, 409);
  const reason = await incompatible.text();
  assert.match(reason, /Incompatible lease protocol/);
  const smoke = await client.smokeLease();
  assert.equal(smoke.smoke, true);
  await client.syncUpdates({ report: null, request: null, rollout: worker });
  const preview = await primary.adminFetch('/api/v1/updates/cluster', {
    method: 'POST',
    body: { action: 'preview' },
  });
  const plan = await preview.json();
  assert.equal(plan.nodes[1].channel, 'docker');
});

it('targets a single satellite and keeps an existing drain after success', async () => {
  await using f = await fixture();
  await f.services.nodes.setDraining(second, true, { by: 'operator' });
  const plan = await control(f.ctx, { action: 'start', node: second }, 'owner');
  assert.deepEqual(
    plan.nodes.map(row => row.id),
    [f.nodeId, second]
  );
  await reportHealthyAfterDrain(f, second);
  await f.tick();
  await f.tick();
  const node = await f.services.nodes.get(second);
  assert.equal(node.draining, true);
  const end = await f.act('status');
  assert.equal(end.status, 'complete');
});

it('reconciles the original attempt after leader failover', async () => {
  for (const outcome of ['cancelled', 'timeout', 'healthy']) {
    await using f = await fixture(true);
    await f.begin();
    const leader = { ...f.ctx, nodeId: 'n_cccccccccc' };
    f.ctx.isLeader = () => false;
    const before = await f.act('status');
    const tick = () =>
      rolloutTick(leader, async () => assert.fail('retargeted install'));
    if (outcome === 'cancelled') {
      await control(leader, { action: 'cancel' }, 'owner');
    } else if (outcome === 'timeout') {
      f.clock.advance(16 * 60000);
      await f.services.nodes.heartbeat(first);
    } else {
      await tick();
      const task = await exchange(leader, first, worker);
      assert.ok(task);
      assert.equal(task.id, before.nodes[1]?.attempt);
      await exchange(leader, first, {
        ...worker,
        id: task.id,
        version: VERSION,
        state: 'healthy',
      });
    }
    await tick();
    const after = await f.act('status');
    assert.equal(after.primary, f.nodeId);
    assert.equal(after.nodes[1]?.state, outcome);
    const node = await f.services.nodes.get(first);
    assert.equal(node.draining, false);
    if (outcome !== 'healthy') {
      await control(leader, { action: 'start' }, 'owner');
    }
  }
});

it('requires coordinated member upgrades and permits satellite reconciliation', async () => {
  await using f = await fixture(true);
  await f.services.kv.set('updates', `report:${f.nodeId}`, {
    items: [{ id: 'vespiary', latest: '999.0.0' }],
  });
  for (const node of [undefined, f.nodeId, first]) {
    const start = () => control(f.ctx, { action: 'start', node }, 'owner');
    if (node !== first) {
      await assert.rejects(start, /stop all PostgreSQL members/);
      const plan = await f.act('preview');
      assert.equal(plan.nodes[0]?.state, 'blocked');
    } else {
      const plan = await start();
      assert.equal(plan.version, VERSION);
      await f.tick();
      await f.tick();
      await f.tick();
      const satellite = await f.services.nodes.get(first);
      assert.equal(satellite.draining, true);
    }
  }
});

it('defers automatic rollout until satellite channels are known', async () => {
  for (const channel of /** @type {const} */ (['docker', 'unavailable'])) {
    await using f = await fixture();
    await f.services.kv.delete('updates', `channel:${first}`);
    await f.services.settings.update('updates', {
      cluster: { auto: 'after-primary', window: '23:30-01:00' },
    });
    await f.tick();
    const pending = await f.act('status');
    assert.equal(pending.status, 'preview');
    assert.equal(pending.nodes[1]?.channel, 'unknown');
    await exchange(f.ctx, first, { ...worker, channel });
    for (let round = 0; round < 5; round += 1) {
      await f.tick();
    }
    const plan = await f.act('status');
    assert.equal(plan.nodes[1]?.channel, channel);
    assert.equal(
      plan.nodes[1]?.state,
      channel === 'docker' ? 'installing' : 'blocked'
    );
  }
});
