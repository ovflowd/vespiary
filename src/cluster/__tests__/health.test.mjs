import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { ownBuild } from '#core/build.mjs';
import { createLogger } from '#core/logger.mjs';
import {
  addOwner,
  createProject,
  createTestServices,
} from '#test/services.mjs';

import { STALE_AFTER_MS } from '../constants.mjs';
import { noteState } from '../forward-state.mjs';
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

  it('says when a member that lands on one approval joins or comes back, leading or not', async () => {
    await using t = await createTestServices();
    const ctx = contextFor(t, { leader: false });
    const { nodes, settings } = t.services;
    const alerts = () => t.eventsOf('alert').map(event => event.data);
    for (const id of ['ada', 'bea']) {
      await addOwner(t, id);
      await t.services.webSessions.addCredential({
        id: `key-${id}`,
        userLabel: 'Laptop',
        personId: id,
        publicKey: Buffer.from('key'),
      });
    }
    await settings.update('landing', { minApprovals: 2 });
    const monitor = createNodeMonitor(ctx);
    const old = {
      id: 'n_old',
      name: 'old',
      role: /** @type {const} */ ('member'),
      version: '0.3.0-rc.11',
    };
    await nodes.register({
      ...old,
      id: 'n_sat',
      name: 'sat',
      role: 'satellite',
    });
    await monitor.check();
    assert.deepEqual(alerts(), []);
    await nodes.register(old);
    await monitor.check();
    await monitor.check();
    assert.deepEqual(
      alerts().map(({ kind }) => kind),
      ['merge.older_member']
    );
    assert.match(String(alerts()[0].text), /^old runs Vespiary 0\.3\.0-rc\.11/);
    t.clock.advance(1000);
    await nodes.register(old);
    await monitor.check();
    assert.equal(alerts().length, 2);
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

      const launchProblem = 'the agent user cannot start a job';
      await nodes.heartbeat('n_sat', { stats: { launchProblem } });
      await monitor.check();
      await monitor.check();
      await nodes.heartbeat('n_sat', { stats: { launchProblem: '' } });
      await monitor.check();
      assert.deepEqual(kinds().slice(3), [
        'executor.launch',
        'executor.launch_works',
      ]);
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

  it('says why the SSH connection to a silent node is down', async () => {
    const t = await createTestServices();
    const ctx = contextFor(t, { leader: true });
    const { joinCodes, nodes } = t.services;
    try {
      for (const id of ['n_down', 'n_up']) {
        const code = await joinCodes.create({
          label: id,
          ttl: null,
          forward: {
            target: {
              host: id.replace('_', '-'),
              port: 22,
              user: 'me',
              hostKey: 'ssh-ed25519 AAAA',
            },
            publicKey: 'ssh-ed25519 AAAA',
            privateKey: 'PRIVATE',
          },
        });
        await joinCodes.bind(code.id, id);
        await nodes.register({
          id,
          name: id,
          role: 'satellite',
          version: '1.0.0',
        });
        const up = id === 'n_up';
        await noteState(
          ctx,
          { id: code.id },
          {
            state: up ? 'connected' : 'down',
            since: t.clock.now(),
            error: up ? null : 'The machine does not answer. Is it on?',
          }
        );
      }
      t.clock.advance(STALE_AFTER_MS + 1);

      await createNodeMonitor(ctx).check();

      const texts = Object.fromEntries(
        t.eventsOf('alert').map(({ data }) => [data.nodeId, data.text])
      );
      assert.match(
        texts.n_down,
        /leases expire\. The SSH connection to it is down\. The machine does not answer\. Is it on\?$/
      );
      assert.match(texts.n_up, /leases expire\.$/);
    } finally {
      await t.cleanup();
    }
  });

  it('says which nodes run the same build, and nothing of those it cannot tell', async () => {
    const t = await createTestServices();
    const { nodes } = t.services;
    const own = await ownBuild();
    try {
      /** @type {[string, 'member' | 'satellite', Record<string, unknown>][]} */
      const rows = [
        [t.nodeId, 'member', {}],
        ['n_same', 'satellite', { build: own }],
        ['n_other', 'satellite', { build: '0123456789ab' }],
        ['n_older', 'satellite', {}],
        ['n_odd', 'satellite', { build: 'x'.repeat(5000) }],
        ['n_member', 'member', {}],
      ];
      for (const [id, role, stats] of rows) {
        await nodes.register({ id, name: id, role, version: '1.0.0' });
        await nodes.heartbeat(id, { stats });
      }

      const view = await clusterView(contextFor(t, { leader: true }));

      assert.deepEqual(
        Object.fromEntries(
          view.nodes.map(node => [node.id, [node.build, node.sameBuild]])
        ),
        {
          [t.nodeId]: [own, true],
          n_same: [own, true],
          n_other: ['0123456789ab', false],
          n_older: [null, null],
          n_odd: [null, null],
          n_member: [null, null],
        }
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
