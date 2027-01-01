/** @import { LeaderElector } from '../types.d.ts' */
/** @import { Store } from '#store/types.d.ts' */
/** @import { ManualClock } from '#test/types.d.ts' */
/** @import { createEventBus } from '#core/events.mjs' */
/** @import { VespiaryEvent } from '#core/types.d.ts' */
/** @import { createPaths } from '#core/paths.mjs' */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createLogger } from '#core/logger.mjs';
import { createSecrets } from '#core/secrets.mjs';
import { createServices } from '#services/index.mjs';
import { createTestServices, TEST_KEY } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { LEADER_LEASE } from '../constants.mjs';
import { createLeaderElector } from '../leader.mjs';

/** @import { Services } from '#services/types.d.ts' */

const TTL = 20_000;
const log = createLogger({ level: 'silent' });

/**
 * Two nodes' services over one shared store and one manual clock: the shape of
 * a postgres cluster.
 * @param {'sqlite' | 'postgres'} driver
 * @returns {Promise<{ a: LeaderElector & { changes: boolean[]; }; b: LeaderElector & { changes: boolean[]; }; other: Services; elector: (nodeId: string, services: Services, mode?: 'standalone' | 'member' | 'satellite') => LeaderElector & { changes: boolean[]; }; services: Services; store: Store; storePath: string | null; clock: ManualClock; events: ReturnType<typeof createEventBus>; recorded: VespiaryEvent[]; paths: ReturnType<typeof createPaths>; nodeId: string; eventsOf(type: string): VespiaryEvent[]; cleanup(): Promise<void>; [Symbol.asyncDispose](): PromiseLike<void>; }>}
 */
async function twoNodes(driver) {
  const base = await createTestServices({ driver, nodeId: 'n_alpha' });
  const other = createServices({
    store: base.store,
    events: base.events,
    log,
    clock: base.clock,
    secrets: createSecrets(TEST_KEY),
    paths: base.paths,
    nodeId: 'n_beta',
  });
  /**
   * @param {string} nodeId
   * @param {Services} services
   * @param {'standalone' | 'member' | 'satellite'} [mode]
   * @returns {LeaderElector & { changes: boolean[]; }}
   */
  const elector = (nodeId, services, mode = 'member') => {
    const instance = createLeaderElector(
      {
        config: /** @type {any} */ ({ cluster: { mode } }),
        services,
        log,
        nodeId,
        clock: base.clock,
        monotonic: () => base.clock.now(),
      },
      { ttlMs: TTL, renewMs: 3_600_000 }
    );
    /** @type {boolean[]} */
    const changes = [];
    instance.on('change', leader => changes.push(leader));
    return Object.assign(instance, { changes });
  };
  return {
    ...base,
    a: elector('n_alpha', base.services),
    b: elector('n_beta', other),
    other,
    elector,
  };
}

for (const driver of DRIVERS) {
  describe(`leader election (${driver})`, () => {
    it('lets exactly one of two racing electors lead, and keeps it there while it renews', async () => {
      const t = await twoNodes(driver);
      try {
        await Promise.all([t.a.start(), t.b.start()]);
        assert.equal(Number(t.a.isLeader()) + Number(t.b.isLeader()), 1);
        const first = t.a.isLeader() ? t.a : t.b;
        assert.equal(first.epoch(), 1);
        for (let round = 0; round < 20; round++) {
          t.clock.advance(5_000);
          await Promise.all([t.a.refresh(), t.b.refresh()]);
          assert.equal(
            Number(t.a.isLeader()) + Number(t.b.isLeader()),
            1,
            `round ${round}`
          );
          assert.equal(first.isLeader(), true);
        }
        assert.deepEqual(
          first.changes,
          [],
          'winning during start() is read from isLeader(), not emitted'
        );
        const lease = await t.services.leases.get(LEADER_LEASE);
        assert.equal(lease?.epoch, 1);
      } finally {
        await t.a.stop();
        await t.b.stop();
        await t.cleanup();
      }
    });

    it('hands over after the TTL when the leader crashes, with a new fencing epoch', async () => {
      const t = await twoNodes(driver);
      try {
        await t.a.start();
        await t.b.start();
        assert.equal(t.a.isLeader(), true);
        assert.equal(t.b.isLeader(), false);
        await t.a.stop({ release: false });

        t.clock.advance(TTL / 2);
        await t.b.refresh();
        assert.equal(
          t.b.isLeader(),
          false,
          "the crashed leader's lease is still valid"
        );

        t.clock.advance(TTL / 2 + 1);
        await t.b.refresh();
        assert.equal(t.b.isLeader(), true);
        assert.equal(t.b.epoch(), 2);
        assert.deepEqual(t.b.changes, [true]);
        const changed = t.eventsOf('leader.changed').map(event => event.data);
        assert.deepEqual(
          changed
            .filter(data => data.leader)
            .map(data => [data.nodeId, data.epoch]),
          [
            ['n_alpha', 1],
            ['n_beta', 2],
          ]
        );
      } finally {
        await t.b.stop();
        await t.cleanup();
      }
    });

    it('fences a stale leader: verify() fails and it steps down once a peer took over', async () => {
      const t = await twoNodes(driver);
      try {
        await t.a.start();
        await t.b.start();
        // a stalls (no renewals) past its TTL; b takes over.
        t.clock.advance(TTL + 1);
        await t.b.refresh();
        assert.equal(t.b.epoch(), 2);
        assert.equal(t.a.isLeader(), true, 'a has not noticed yet');
        assert.equal(t.a.epoch(), 1);

        const renewed = await t.services.leases.renew(
          LEADER_LEASE,
          'n_alpha',
          1,
          TTL
        );
        assert.equal(renewed, false, 'the store refuses the stale epoch');
        const valid = await t.a.verify();
        assert.equal(valid, false);
        assert.equal(t.a.isLeader(), false);
        assert.deepEqual(t.a.changes, [false]);

        await t.a.refresh();
        assert.equal(t.a.isLeader(), false, 'a cannot win back a live lease');
        const stillValid = await t.b.verify();
        assert.equal(stillValid, true);
      } finally {
        await t.a.stop();
        await t.b.stop();
        await t.cleanup();
      }
    });

    it('re-elects itself with a new epoch when its own lease lapsed untaken', async () => {
      const t = await twoNodes(driver);
      try {
        await t.a.start();
        t.clock.advance(TTL + 1);
        await t.a.refresh();
        assert.equal(t.a.isLeader(), true);
        assert.equal(t.a.epoch(), 2);
        assert.deepEqual(t.a.changes, [false, true]);
      } finally {
        await t.a.stop();
        await t.cleanup();
      }
    });

    it('steps down when renewals fail for more than TTL/2', async () => {
      const t = await twoNodes(driver);
      let failing = false;
      const services = {
        ...t.services,
        leases: {
          ...t.services.leases,
          /** @type {typeof t.services.leases.renew} */
          async renew(...args) {
            if (failing) {
              throw new Error('database unreachable');
            }
            const ok = await t.services.leases.renew(...args);
            return ok;
          },
        },
      };
      const flaky = t.elector('n_alpha', services);
      try {
        await flaky.start();
        assert.equal(flaky.isLeader(), true);
        failing = true;
        t.clock.advance(5_000);
        await flaky.refresh();
        assert.equal(flaky.isLeader(), true, 'one failed renewal is tolerated');
        t.clock.advance(5_001);
        await flaky.refresh();
        assert.equal(flaky.isLeader(), false);
        assert.deepEqual(flaky.changes, [false]);
      } finally {
        await flaky.stop();
        await t.cleanup();
      }
    });

    it('measures renewal failures on the monotonic clock, not the wall clock', async () => {
      const t = await twoNodes(driver);
      let failing = false;
      let elapsed = 0;
      const services = {
        ...t.services,
        leases: {
          ...t.services.leases,
          /** @type {typeof t.services.leases.renew} */
          async renew(...args) {
            if (failing) {
              throw new Error('database unreachable');
            }
            const ok = await t.services.leases.renew(...args);
            return ok;
          },
        },
      };
      const elector = createLeaderElector(
        {
          config: /** @type {any} */ ({ cluster: { mode: 'member' } }),
          services,
          log,
          nodeId: 'n_alpha',
          clock: t.clock,
          monotonic: () => elapsed,
        },
        { ttlMs: TTL, renewMs: 3_600_000 }
      );
      try {
        await elector.start();
        failing = true;
        elapsed += TTL / 2 + 1;
        await elector.refresh();
        assert.equal(
          elector.isLeader(),
          false,
          'a wall clock that stood still (or stepped back) does not matter'
        );
      } finally {
        await elector.stop();
        await t.cleanup();
      }
    });

    it('releases the lease on a clean stop so a peer takes over at once', async () => {
      const t = await twoNodes(driver);
      try {
        await t.a.start();
        await t.b.start();
        await t.a.stop();
        assert.deepEqual(t.a.changes, [false]);
        await t.b.refresh();
        assert.equal(t.b.isLeader(), true);
        assert.equal(t.b.epoch(), 2);
      } finally {
        await t.b.stop();
        await t.cleanup();
      }
    });

    it('records leader.changed only when the leading node changes, not on each restart of the same one', async () => {
      const t = await twoNodes(driver);
      try {
        for (let restart = 0; restart < 3; restart++) {
          const again = t.elector('n_alpha', t.services);
          await again.start();
          assert.equal(again.isLeader(), true);
          await again.stop();
        }
        const leaders = () =>
          t
            .eventsOf('leader.changed')
            .map(event => [event.data.nodeId, event.data.leader]);
        assert.deepEqual(leaders(), [['n_alpha', true]]);

        await t.b.start();
        assert.equal(t.b.isLeader(), true);
        await t.b.stop();
        await t.a.start();
        assert.deepEqual(leaders(), [
          ['n_alpha', true],
          ['n_beta', true],
          ['n_alpha', true],
        ]);
      } finally {
        await t.a.stop();
        await t.cleanup();
      }
    });

    it('never makes a satellite the leader', async () => {
      const t = await twoNodes(driver);
      try {
        const satellite = t.elector('n_alpha', t.services, 'satellite');
        await satellite.start();
        await satellite.refresh();
        assert.equal(satellite.isLeader(), false);
        assert.equal(satellite.epoch(), 0);
        const lease = await t.services.leases.get(LEADER_LEASE);
        assert.equal(lease, null);
        await satellite.stop();
      } finally {
        await t.cleanup();
      }
    });
  });
}

describe('leader election with a stalled store', () => {
  it('keeps the lead on SQLite when a renewal lands late, as nobody else can take it', async context => {
    await using t = await createTestServices({ nodeId: 'n_alpha' });
    const halfTtl = 10_000;
    let now = 0;
    const elector = createLeaderElector(
      {
        config: /** @type {any} */ ({
          cluster: { mode: 'standalone' },
          store: { driver: 'sqlite' },
        }),
        services: t.services,
        log,
        nodeId: 'n_alpha',
        clock: t.clock,
        monotonic: () => now,
      },
      { ttlMs: 2 * halfTtl, renewMs: 3_600_000 }
    );
    /** @type {boolean[]} */
    const changes = [];
    elector.on('change', leader => changes.push(leader));
    context.mock.timers.enable({ apis: ['setTimeout'] });

    /** @param {number} ms - How long passes */
    const pass = ms => {
      now += ms;
      t.clock.advance(ms);
      context.mock.timers.tick(ms);
    };

    await elector.start();
    const release = Promise.withResolvers();
    const long = t.store.tx(() => release.promise);
    const round = elector.refresh();
    pass(1.5 * halfTtl);
    assert.deepEqual(changes, []);
    release.resolve(undefined);
    await long;
    await round;
    pass(1);

    assert.equal(elector.isLeader(), true);
    assert.equal(elector.epoch(), 1);
    assert.deepEqual(changes, []);
    await elector.stop();
  });

  it('does not take the lease back in the round whose renewal landed after the stall stepped down', async context => {
    const t = await createTestServices({ nodeId: 'n_alpha' });
    const halfTtl = 100;
    let now = 0;
    const stalled = Promise.withResolvers();
    let stall = false;
    const leases = {
      ...t.services.leases,
      /** @type {typeof t.services.leases.renew} */
      async renew(...args) {
        if (stall) {
          await stalled.promise;
        }
        return t.services.leases.renew(...args);
      },
    };
    const elector = createLeaderElector(
      {
        config: /** @type {any} */ ({ cluster: { mode: 'member' } }),
        services: { ...t.services, leases },
        log,
        nodeId: 'n_alpha',
        clock: t.clock,
        monotonic: () => now,
      },
      { ttlMs: 2 * halfTtl, renewMs: 3_600_000 }
    );
    /** @type {boolean[]} */
    const changes = [];
    elector.on('change', leader => changes.push(leader));
    context.mock.timers.enable({ apis: ['setTimeout'] });
    try {
      await elector.start();
      assert.equal(elector.isLeader(), true);
      stall = true;
      const round = elector.refresh();
      now += halfTtl;
      context.mock.timers.tick(halfTtl);
      assert.deepEqual(changes, [false], 'the stall steps down on time');
      stalled.resolve(undefined);
      await round;
      assert.deepEqual(
        changes,
        [false],
        'the late renewal neither re-acquires nor starts leader modules again'
      );
      stall = false;
      await elector.refresh();
      assert.deepEqual(changes, [false, true]);
      // A deadline timed from the stalled renewal would already be due.
      context.mock.timers.tick(halfTtl - 1);
      assert.equal(
        elector.isLeader(),
        true,
        "the next round's deadline is timed from its own start"
      );
    } finally {
      await elector.stop();
      await t.cleanup();
    }
  });
});
