import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { WAIT_TIMEOUT_MS } from '#test/constants.mjs';
import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';
import { waitUntil } from '#test/wait.mjs';

import { createTransactor } from '../transactor.mjs';

/** @import { VespiaryEvent } from '#core/types.d.ts' */

for (const driver of DRIVERS) {
  describe(`events log service (${driver})`, () => {
    /** @type {Awaited<ReturnType<typeof createTestServices>>} */
    let t;
    beforeEach(async () => {
      t = await createTestServices({ driver });
    });
    afterEach(() => t.cleanup());

    it('appends, filters by type and prefix, pages and prunes', async () => {
      await t.services.eventsLog.append('orchestrator.state', {
        data: { state: 'idle' },
      });
      await t.services.eventsLog.append('alert', {
        data: { level: 'warn', kind: 'disk', text: 'low' },
      });
      await t.services.eventsLog.append('orchestrator.state', {
        subject: { kind: 'node', id: 'n_test' },
        data: { state: 'working' },
      });
      const latest = await t.services.eventsLog.latest('orchestrator.state');
      assert.deepEqual(latest?.data, { state: 'working' });
      const prefixed = await t.services.eventsLog.list({
        types: ['orchestrator.'],
      });
      assert.equal(prefixed.length, 2);
      const exact = await t.services.eventsLog.list({ types: ['alert'] });
      assert.equal(exact.length, 1);
      const after = await t.services.eventsLog.list({
        after: prefixed[0]?.id,
        limit: 1,
      });
      assert.equal(after[0]?.type, 'alert');
      const recent = await t.services.eventsLog.recent({ limit: 2 });
      assert.deepEqual(
        recent.map(event => event.type),
        ['orchestrator.state', 'alert']
      );
      const max = await t.services.eventsLog.maxId();
      assert.equal(max, prefixed[1]?.id);
      t.clock.advance(10);
      const pruned = await t.services.eventsLog.prune(t.clock.now());
      assert.equal(pruned, 3);
      assert.equal(t.recorded.length, 3);
    });

    it("reads one orchestrator's newest state, not another's", async () => {
      // An old event without an id was `main`'s.
      await t.services.eventsLog.append('orchestrator.state', {
        data: { state: 'running' },
      });
      // More than a page of the other orchestrator's churn on top.
      for (let index = 0; index < 250; index++) {
        await t.services.eventsLog.append('orchestrator.state', {
          data: {
            orchestratorId: 'second',
            state: index % 2 ? 'failed' : 'starting',
          },
        });
      }

      const main = await t.services.eventsLog.orchestratorState();
      assert.equal(main?.data.state, 'running');
      const second = await t.services.eventsLog.orchestratorState('second');
      assert.equal(second?.data.state, 'failed');
      const none = await t.services.eventsLog.orchestratorState('third');
      assert.equal(none, null);

      await t.services.eventsLog.append('orchestrator.state', {
        data: { orchestratorId: 'main', state: 'stale' },
      });
      const newer = await t.services.eventsLog.orchestratorState('main');
      assert.equal(newer?.data.state, 'stale');
    });

    it('reads the newest states of several orchestrators with one query', async () => {
      for (const [orchestratorId, state] of [
        ['main', 'working'],
        ['second', 'idle'],
        ['second', 'failed'],
        ['removed', 'idle'],
      ]) {
        await t.services.eventsLog.append('orchestrator.state', {
          data: { orchestratorId, state },
        });
      }
      const all = mock.method(t.store, 'all');
      const states = await t.services.eventsLog.orchestratorStates([
        'main',
        'second',
        'third',
      ]);
      assert.equal(all.mock.callCount(), 1);
      assert.deepEqual(
        new Map([...states].map(([id, event]) => [id, event.data.state])),
        new Map([
          ['second', 'failed'],
          ['main', 'working'],
        ])
      );
    });

    it('scrubs a stored event once, and again when its row changes', async () => {
      await t.services.eventsLog.append('alert', {
        data: { level: 'warn', kind: 'disk', text: 'low', disks: ['a'] },
      });
      /**
       * Reads the newest alert.
       * @returns {Promise<VespiaryEvent>}
       */
      const read = async () => {
        const [event] = await t.services.eventsLog.recent({ types: ['alert'] });
        return /** @type {NonNullable<typeof event>} */ (event);
      };
      const first = await read();
      first.data.text = 'changed by a reader';
      const second = await read();
      assert.equal(second.data.text, 'low');
      // Scrubbing makes a new list each time.
      assert.equal(second.data.disks, first.data.disks);

      await t.store.run('UPDATE events SET data = ? WHERE id = ?', [
        '{"text":"Bearer dummy123","password":"dummy","disks":["a"]}',
        first.id,
      ]);
      const third = await read();
      assert.equal(third.data.text, 'Bearer [redacted]');
      assert.doesNotMatch(JSON.stringify(third.data), /dummy/);
    });

    it('keeps the alerts it scrubbed while looking for an orchestrator that never reported', async () => {
      await t.services.eventsLog.append('alert', {
        data: { level: 'warn', kind: 'disk', text: 'low', disks: ['a'] },
      });
      // More states than the reader keeps events.
      await t.store.run(
        `INSERT INTO events (at, type, node_id, data)
         WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2100)
         SELECT 1, 'orchestrator.state', 'n_test', '{"state":"idle"}' FROM n`
      );
      const [first] = await t.services.eventsLog.recent({ types: ['alert'] });
      const states = await t.services.eventsLog.orchestratorStates([
        'main',
        'silent',
      ]);
      const [second] = await t.services.eventsLog.recent({ types: ['alert'] });

      assert.deepEqual([...states.keys()], ['main']);
      assert.ok(first?.data.disks);
      // Scrubbing makes a new list each time.
      assert.equal(second?.data.disks, first.data.disks);
    });

    it('tails rows written by other nodes onto the local bus', async () => {
      const get = mock.method(t.store, 'get');
      const stop = t.services.eventsLog.startRemoteTail({ intervalMs: 10 });
      // The tail's first read sets its baseline: rows written before it are
      // never replayed.
      await get.mock.calls[0]?.result;
      get.mock.restore();
      // The tail may be faster than the two writes.
      const heard = t.events.waitFor(
        'alert',
        event => Boolean(event.remote),
        WAIT_TIMEOUT_MS
      );
      await t.store.run(
        'INSERT INTO events (at, type, node_id, data) VALUES (?, ?, ?, ?)',
        [1, 'alert', 'n_other', '{"text":"hi"}']
      );
      await t.services.eventsLog.append('alert', { data: { text: 'local' } });
      const remote = await heard;
      stop();
      assert.equal(remote?.nodeId, 'n_other');
      assert.deepEqual(remote?.data, { text: 'hi' });
      assert.equal(t.recorded.filter(event => event.remote).length, 1);
    });

    it('misses nothing another node wrote while its first read was slow', async () => {
      const read = t.store.get.bind(t.store);
      const written = Promise.withResolvers();
      let reads = 0;
      const get = mock.method(
        t.store,
        'get',
        async (/** @type {Parameters<typeof read>} */ ...query) => {
          reads += 1;
          if (reads === 1) {
            const row = await read(...query);
            await written.promise;
            return row;
          }
          await written.promise;
          return read(...query);
        }
      );
      const stop = t.services.eventsLog.startRemoteTail({ intervalMs: 5 });
      await sleep(30);
      await t.store.run(
        'INSERT INTO events (at, type, node_id, data) VALUES (?, ?, ?, ?)',
        [1, 'alert', 'n_other', '{"text":"early"}']
      );
      written.resolve(undefined);
      const remote = await t.events.waitFor(
        'alert',
        event => Boolean(event.remote),
        2000
      );
      stop();
      get.mock.restore();
      assert.deepEqual(remote?.data, { text: 'early' });
    });

    it(
      'an event committed late still lands after every id a reader has paged past',
      {
        skip: driver === 'sqlite' && 'sqlite runs one transaction at a time',
      },
      async () => {
        const tx = createTransactor({
          store: t.store,
          events: t.events,
          nodeId: 'n_slow',
          clock: t.clock,
        });
        const held = Promise.withResolvers();
        const appended = Promise.withResolvers();
        const slow = tx.run(async () => {
          await tx.append('alert', null, { text: 'slow' });
          appended.resolve(undefined);
          await held.promise;
        });
        await appended.promise;
        await t.services.eventsLog.append('alert', { data: { text: 'fast' } });
        const seen = await t.services.eventsLog.list();
        held.resolve(undefined);
        await slow;
        const later = await t.services.eventsLog.list({
          after: seen.at(-1)?.id,
        });
        assert.deepEqual(
          [...seen, ...later].map(event => event.data.text),
          ['fast', 'slow']
        );
      }
    );

    it(
      'a commit that is slow to finish does not let a later event overtake it',
      {
        skip: driver === 'sqlite' && 'sqlite runs one transaction at a time',
      },
      async () => {
        const inserted = Promise.withResolvers();
        const commit = Promise.withResolvers();
        /** @type {typeof t.store} */
        const slowCommits = {
          ...t.store,
          tx: (fn, options) =>
            t.store.tx(async db => {
              const value = await fn(db);
              inserted.resolve(undefined);
              await commit.promise;
              return value;
            }, options),
        };
        const tx = createTransactor({
          store: slowCommits,
          events: t.events,
          nodeId: 'n_slow',
          clock: t.clock,
        });
        const slow = tx.run(() => tx.append('alert', null, { text: 'slow' }));
        await inserted.promise;
        let fastDone = false;
        const fast = (async () => {
          await t.services.eventsLog.append('alert', {
            data: { text: 'fast' },
          });
          fastDone = true;
        })();
        await waitUntil(
          async () => {
            const waiting = await t.store.get(
              "SELECT COUNT(*) AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted"
            );

            return fastDone || Number(waiting?.n) > 0;
          },
          { what: 'the later append to finish or wait on the events lock' }
        );
        const seen = await t.services.eventsLog.list();
        commit.resolve(undefined);
        await slow;
        await fast;
        const later = await t.services.eventsLog.list({
          after: seen.at(-1)?.id,
        });
        assert.deepEqual(
          [...seen, ...later].map(event => event.data.text),
          ['slow', 'fast']
        );
      }
    );
  });
}
