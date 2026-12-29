import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createLogger } from '#core/logger.mjs';
import { createProject, createTestServices } from '#test/services.mjs';

import { STALE_AFTER_MS } from '../constants.mjs';
import { clusterView, createNodeMonitor, nodeHealth } from '../health.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */

/**
 * @param {Awaited<ReturnType<typeof createTestServices>>} t
 * @param {{ leader: boolean }} state
 * @returns {ModuleContext}
 */
const contextFor = (t, state) =>
  /** @type {ModuleContext} */ (
    /** @type {unknown} */ ({
      services: t.services,
      clock: t.clock,
      log: createLogger({ level: 'silent' }),
      nodeId: t.nodeId,
      isLeader: () => state.leader,
    })
  );

describe('node health', () => {
  it('keeps quiet during a drained restart and alerts on a later outage', async () => {
    await using t = await createTestServices();
    const ctx = contextFor(t, { leader: true });
    const { nodes } = t.services;
    const node = {
      id: 'n_sat',
      name: 'sat',
      role: /** @type {const} */ ('satellite'),
      version: '1.0.0',
    };
    const monitor = createNodeMonitor(ctx);
    await nodes.register(node);
    await nodes.setDraining(node.id, true, { by: 'test' });
    t.clock.advance(STALE_AFTER_MS + 1);
    await monitor.check();
    assert.deepEqual(t.eventsOf('alert'), []);
    const view = await clusterView(ctx);
    assert.equal(view.nodes.find(row => row.id === node.id)?.health, 'stale');

    await nodes.register(node);
    await monitor.check();
    assert.deepEqual(t.eventsOf('alert'), []);
    await nodes.setDraining(node.id, false, { by: 'test' });
    t.clock.advance(STALE_AFTER_MS + 1);
    await monitor.check();
    await nodes.setDraining(node.id, true, { by: 'test' });
    await monitor.check();
    assert.deepEqual(
      t.eventsOf('alert').map(({ data }) => data.kind),
      ['node.stale']
    );
    await nodes.heartbeat(node.id);
    await monitor.check();
    assert.deepEqual(
      t.eventsOf('alert').map(({ data }) => data.kind),
      ['node.stale', 'node.recovered']
    );
  });

  it('classifies nodes by their last heartbeat', () => {
    const node = /** @type {any} */ ({
      lastSeenAt: 1_000,
      capabilities: ['agents'],
    });
    assert.equal(nodeHealth(node, 1_000 + STALE_AFTER_MS), 'online');
    assert.equal(nodeHealth(node, 1_001 + STALE_AFTER_MS), 'stale');
  });

  it('lets a node that only shares files fall asleep instead of going stale', () => {
    const laptop = /** @type {any} */ ({
      lastSeenAt: 1_000,
      capabilities: ['files'],
    });
    const runnerBox = /** @type {any} */ ({
      lastSeenAt: 1_000,
      capabilities: ['runners', 'files'],
    });
    assert.equal(nodeHealth(laptop, 1_000 + STALE_AFTER_MS), 'online');
    assert.equal(nodeHealth(laptop, 1_001 + STALE_AFTER_MS), 'asleep');
    assert.equal(nodeHealth(runnerBox, 1_001 + STALE_AFTER_MS), 'stale');
  });

  it('says once that no jobs start on a satellite, again after its restart, and when they do', async () => {
    const t = await createTestServices();
    const ctx = contextFor(t, { leader: true });
    const { nodes } = t.services;
    const satellite = {
      id: 'n_sat',
      name: 'sat',
      role: /** @type {const} */ ('satellite'),
      version: '1.0.0',
    };
    const kinds = () =>
      t.eventsOf('alert').map(event => String(event.data.kind));
    try {
      await nodes.register(satellite);
      t.clock.advance(1000);
      const monitor = createNodeMonitor(ctx);
      const stats = { gitSandbox: 'Git cannot run\u0007\nin its sandbox' };
      await nodes.heartbeat('n_sat', { stats });
      await monitor.check();
      await monitor.check();
      const [{ data }] = t.eventsOf('alert');
      assert.equal(
        data.text,
        'No jobs start on sat. It says: “Git cannot run in its sandbox”'
      );
      assert.equal(data.nodeId, 'n_sat');
      assert.deepEqual(kinds(), ['executor.git_sandbox']);

      // Its daemon starts again. What the primary has is of the last start,
      // and the first heartbeat comes before the first try of the sandbox.
      t.clock.advance(1000);
      await nodes.register(satellite);
      await monitor.check();
      t.clock.advance(1000);
      await nodes.heartbeat('n_sat', { stats: {} });
      await monitor.check();
      assert.equal(kinds().length, 1, 'it has not said yet');
      await nodes.heartbeat('n_sat', { stats });
      await monitor.check();
      await monitor.check();
      assert.deepEqual(kinds().slice(1), ['executor.git_sandbox']);

      await nodes.heartbeat('n_sat', { stats: {} });
      await monitor.check();
      assert.equal(kinds().length, 2, 'silence is not good news');
      await nodes.heartbeat('n_sat', { stats: { gitSandbox: '' } });
      await monitor.check();
      await monitor.check();
      assert.deepEqual(kinds().slice(2), ['executor.git_sandbox_works']);
    } finally {
      await t.cleanup();
    }
  });

  it('alerts once when a node goes stale and once when it is back, only while leader', async () => {
    const t = await createTestServices();
    const state = { leader: false };
    const ctx = contextFor(t, state);
    try {
      await t.services.nodes.register({
        id: 'n_one',
        name: 'one',
        role: 'member',
        version: '1.0.0',
      });
      await t.services.nodes.register({
        id: 'n_two',
        name: 'two',
        role: 'member',
        version: '1.0.0',
      });
      const monitor = createNodeMonitor(ctx);
      t.clock.advance(STALE_AFTER_MS + 1);
      await t.services.nodes.heartbeat('n_one');

      await monitor.check();
      assert.equal(t.eventsOf('alert').length, 0, 'followers do not watch');

      state.leader = true;
      await monitor.check();
      await monitor.check();
      const stale = t.eventsOf('alert').map(event => event.data);
      assert.deepEqual(
        stale.map(data => [data.kind, data.nodeId, data.level]),
        [['node.stale', 'n_two', 'warn']]
      );

      const view = await clusterView(ctx);
      assert.deepEqual(
        view.nodes.map(node => [node.id, node.health]),
        [
          ['n_one', 'online'],
          ['n_two', 'stale'],
        ]
      );

      const failover = createNodeMonitor(ctx);
      await failover.check();
      assert.equal(
        t.eventsOf('alert').length,
        1,
        'a new leader remembers what was already reported'
      );

      await t.services.nodes.heartbeat('n_two');
      await t.services.nodes.setDraining('n_two', true, { by: 'test' });
      await failover.check();
      const all = t
        .eventsOf('alert')
        .map(event => [event.data.kind, event.data.nodeId]);
      assert.deepEqual(all, [
        ['node.stale', 'n_two'],
        ['node.recovered', 'n_two'],
      ]);
      const drained = await clusterView(ctx);
      assert.equal(
        drained.nodes.find(node => node.id === 'n_two')?.health,
        'draining'
      );
    } finally {
      await t.cleanup();
    }
  });

  it('raises no alert for a files-only node that went quiet', async () => {
    const t = await createTestServices();
    const ctx = contextFor(t, { leader: true });
    try {
      await t.services.nodes.register({
        id: 'n_laptop',
        name: 'laptop',
        role: 'satellite',
        version: '1.0.0',
        platform: 'darwin',
        capabilities: ['files'],
      });
      t.clock.advance(STALE_AFTER_MS + 1);
      await createNodeMonitor(ctx).check();
      assert.equal(t.eventsOf('alert').length, 0);
      const view = await clusterView(ctx);
      assert.equal(view.nodes[0]?.health, 'asleep');
    } finally {
      await t.cleanup();
    }
  });
});

for (const memory of [false, true]) {
  it(`alerts once after 15 minutes and resolves on lease (memory held: ${memory})`, async t => {
    const fixture = await createTestServices();
    t.after(() => fixture.cleanup());
    const ctx = contextFor(fixture, { leader: true });
    const { queue, nodes } = ctx.services;
    const project = await createProject(ctx.services);
    await nodes.register({
      id: 'worker',
      name: 'worker',
      role: 'member',
      version: '1',
      capacity: 1,
    });
    await nodes.heartbeat('worker', { stats: { waitingForMemory: memory } });
    await queue.enqueue(
      { project: project.id, title: 'run', prompt: 'work' },
      { by: 'tester' }
    );
    const monitor = createNodeMonitor(ctx);
    await monitor.check();
    fixture.clock.advance(900000);
    await nodes.heartbeat('worker');
    await monitor.check();
    assert.equal(fixture.eventsOf('alert').length, 0);
    fixture.clock.advance(1);
    await monitor.check();
    await monitor.check();
    const [alert] = fixture.eventsOf('alert');
    assert.equal(alert.data.kind, 'queue.stalled');
    assert.match(
      String(alert.data.text),
      memory ? /memory pressure/ : /free slots/
    );
    await nodes.heartbeat('worker', { stats: {} });
    await queue.lease({ nodeId: 'worker' });
    await monitor.check();
    const alerts = fixture.eventsOf('alert');
    assert.equal(alerts.length, 2);
    assert.equal(alerts[1].data.resolves, 'queue.stalled');
  });
}

it('explains an unreachable provider once even when the primary has a login', async () => {
  await using t = await createTestServices();
  const ctx = contextFor(t, { leader: true });
  const { queue, nodes } = ctx.services;
  const project = await createProject(ctx.services);
  for (const [id, capacity] of /** @type {const} */ ([
    ['primary', 0],
    ['worker', 2],
  ])) {
    await nodes.register({
      id,
      name: id,
      role: 'member',
      version: '1',
      capacity,
    });
    await queue.lease({
      nodeId: id,
      capacity,
      unavailable: capacity ? { claude: 'is signed out' } : {},
    });
  }
  const job = await queue.enqueue(
    { project: project.id, title: 'run', prompt: 'work', provider: 'claude' },
    { by: 'tester' }
  );
  const fleet = await nodes.list();
  const reason = await queue.jobHold(job.id, fleet);
  assert.match(reason ?? '', /Claude.*sign in/i);
  const held = await queue.holds(fleet);
  assert.deepEqual(held.reasons, { [String(reason)]: 1 });
  const monitor = createNodeMonitor(ctx);
  await monitor.check();
  t.clock.advance(900001);
  await nodes.heartbeat('primary');
  await nodes.heartbeat('worker');
  await monitor.check();
  await monitor.check();
  const alerts = t
    .eventsOf('alert')
    .filter(event => event.data.kind === 'queue.stalled');
  assert.equal(alerts.length, 1);
  assert.ok(String(alerts[0].data.text).includes(String(reason)));
  const leased = await queue.lease({ nodeId: 'worker', unavailable: {} });
  assert.equal(leased?.provider, 'claude');
});
