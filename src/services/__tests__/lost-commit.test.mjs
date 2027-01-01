import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { createEventBus } from '#core/events.mjs';
import { createLogger } from '#core/logger.mjs';
import { createPaths } from '#core/paths.mjs';
import { createSecrets } from '#core/secrets.mjs';
import { CommitUnknown } from '#store/errors.mjs';
import { migrate } from '#store/migrate.mjs';
import { openPostgresStore } from '#store/postgres.mjs';
import { createManualClock } from '#test/clock.mjs';
import { TEST_KEY, TEST_NODE_ID } from '#test/constants.mjs';
import { openPgProxy } from '#test/pg-proxy.mjs';
import { createTestSchema, PG_URL } from '#test/stores.mjs';
import { waitUntil } from '#test/wait.mjs';

import { COMMIT_RETRY_MS, PG_EVENTS_LOCK } from '../constants.mjs';
import { createServices } from '../index.mjs';

/** @import { EventBus } from '#core/events.mjs' */
/** @import { Store } from '#store/types.d.ts' */
/** @import { PgProxy } from '#test/types.d.ts' */

/** What the settings of these tests start from and change to. */
const [BEFORE, AFTER] = [1000, 1200];

/**
 * Services whose database is behind a proxy, and what their bus carried.
 *
 * @param {{ lockMs?: number }} [options] - The wait for a lock
 * @returns {Promise<{ services: ReturnType<typeof createServices>, proxy: PgProxy, events: EventBus, heard: string[], other: Store } & AsyncDisposable>}
 * The services, the proxy, the bus, the types of its events, and a store
 * past the proxy
 */
const openCase = async (options = {}) => {
  await using resources = new AsyncDisposableStack();
  const schema = await createTestSchema(String(PG_URL));
  resources.use(schema);
  const other = openPostgresStore({ url: schema.url });
  resources.defer(() => other.close());
  await migrate(other);
  const proxy = await openPgProxy(schema.url);
  resources.use(proxy);
  const limits = { answerMs: 500, ...options };
  const store = openPostgresStore({ url: proxy.url, limits });
  resources.defer(async () => {
    void store.hurry(1);
    await store.close();
  });
  const events = createEventBus();
  /** @type {string[]} */
  const heard = [];
  events.on('*', event => heard.push(event.type));
  const services = createServices({
    store,
    events,
    log: createLogger({ level: 'silent' }),
    clock: createManualClock(),
    secrets: createSecrets(TEST_KEY),
    paths: createPaths('/nonexistent'),
    nodeId: TEST_NODE_ID,
  });
  await services.settings.update(
    'swarm',
    { memoryTokens: BEFORE },
    { by: 'test' }
  );
  heard.length = 0;
  const owned = resources.move();

  return {
    services,
    proxy,
    events,
    heard,
    other,
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
};

/**
 * Changes the setting these tests look at.
 *
 * @param {ReturnType<typeof createServices>} services - The services
 * @returns {ReturnType<ReturnType<typeof createServices>['settings']['update']>}
 * The new entry
 */
const change = ({ settings }) =>
  settings.update('swarm', { memoryTokens: AFTER }, { by: 'test' });

/**
 * Whether that change is stored.
 *
 * @param {Store} other - A store past the proxy
 * @returns {Promise<boolean>} True once it is
 */
const saved = async other => {
  const row = await other.get(
    "SELECT version FROM settings WHERE key = 'swarm'"
  );

  return row?.version === 2;
};

/**
 * Two leases of one node.
 *
 * @param {ReturnType<typeof createServices>} services - The services
 * @returns {Promise<{ id: string, token: string }[]>} The leases
 */
const twoLeases = async ({ projects, queue }) => {
  await projects.create({
    name: 'demo',
    sourceKind: 'path',
    source: '/srv/demo',
  });
  const leases = [];
  for (const title of ['one', 'two']) {
    await queue.enqueue(
      { project: 'demo', title, prompt: 'Go.', provider: 'claude' },
      { by: 'test' }
    );
    const job = await queue.lease({ nodeId: TEST_NODE_ID });
    assert.ok(job);
    leases.push({ id: job.id, token: String(job.leaseToken) });
  }

  return leases;
};

describe(
  'the write that renews all leases of a node',
  { skip: !PG_URL },
  () => {
    for (const fate of /** @type {const} */ (['cut', 'drop', 'silence'])) {
      it(`leaves each lease renewed when it gets no answer (${fate})`, async () => {
        await using t = await openCase();
        const leases = await twoLeases(t.services);
        t.proxy.breakAt('UPDATE jobs SET lease_expires_at', fate);

        const beats = await Promise.all(t.services.queue.heartbeats(leases));

        for (const [index, { leaseExpiresAt }] of beats.entries()) {
          const job = await t.services.jobs.get(leases[index].id);
          assert.equal(job.leaseExpiresAt, leaseExpiresAt);
        }
      });
    }

    it('takes no lease for lost while the database is away', async () => {
      await using t = await openCase();
      const leases = await twoLeases(t.services);
      t.proxy.refuse();

      const answers = await Promise.allSettled(
        t.services.queue.heartbeats(leases)
      );

      for (const answer of answers) {
        assert.equal(answer.status, 'rejected');
        assert.equal(answer.reason.code, 'E_UNAVAILABLE');
      }
    });
  }
);

describe('a change whose COMMIT gets no answer', { skip: !PG_URL }, () => {
  for (const fate of /** @type {const} */ (['cut', 'silence', 'late'])) {
    it(`is heard of once it is found (${fate})`, async () => {
      await using t = await openCase();
      t.proxy.breakAt('COMMIT', fate);

      await assert.rejects(change(t.services), CommitUnknown);

      await waitUntil(() => t.heard.length > 0, { what: 'the event' });
      const { memoryTokens } = await t.services.settings.get('swarm');
      assert.equal(memoryTokens, AFTER);
      assert.deepEqual(t.heard, ['settings.changed']);
    });
  }

  it('does not put an older setting over a newer one', async () => {
    await using t = await openCase();
    t.proxy.breakAt('COMMIT', 'silence');
    const first = assert.rejects(change(t.services), CommitUnknown);
    await waitUntil(() => saved(t.other), { what: 'the change to be saved' });

    await t.services.settings.update(
      'swarm',
      { memoryTokens: AFTER + 1 },
      { by: 'test' }
    );
    await first;
    await waitUntil(() => t.heard.length > 1, { what: 'the first event' });

    const { memoryTokens } = await t.services.settings.get('swarm');
    assert.equal(memoryTokens, AFTER + 1);
  });

  it('is still found when the first look fails for another reason', async () => {
    await using t = await openCase({ lockMs: 100 });
    t.proxy.breakAt('COMMIT', 'silence');
    const changed = assert.rejects(change(t.services), CommitUnknown);
    await waitUntil(() => saved(t.other), { what: 'the change to be saved' });

    await t.other.tx(async db => {
      await db.get('SELECT pg_advisory_xact_lock(?)', [PG_EVENTS_LOCK]);
      await changed;
      await sleep(300);
      assert.deepEqual(t.heard, []);
    });

    await waitUntil(() => t.heard.length > 0, { what: 'the event' });
  });

  it('is not taken for another that got its number after a failover', async () => {
    await using t = await openCase();
    t.proxy.breakAt('COMMIT', 'drop');
    await change(t.services).catch(() => t.proxy.refuse());
    const last = await t.other.get(
      'SELECT last_value AS id FROM events_id_seq'
    );
    await t.other.run(
      "INSERT INTO events (id, at, type, node_id, data) VALUES (?, 1, 'other', 'n_other', '{}')",
      [last?.id]
    );

    t.proxy.restore();
    await sleep(COMMIT_RETRY_MS * 2);

    assert.deepEqual(t.heard, []);
  });

  it('gives a queued job although the database goes away right after it', async () => {
    await using t = await openCase();
    await t.services.projects.create({
      name: 'demo',
      sourceKind: 'path',
      source: '/srv/demo',
    });
    t.events.on('job.queued', () => t.proxy.refuse());

    const job = await t.services.queue.enqueue(
      { project: 'demo', title: 'Edit', prompt: 'Go.', provider: 'claude' },
      { by: 'test' }
    );

    assert.equal(job.state, 'queued');
  });

  it('changes nothing here when the server never got it', async () => {
    await using t = await openCase();
    t.proxy.breakAt('COMMIT', 'drop');

    await assert.rejects(change(t.services), CommitUnknown);
    await sleep(300);

    const { memoryTokens } = await t.services.settings.get('swarm');
    assert.equal(memoryTokens, BEFORE);
    assert.deepEqual(t.heard, []);
  });

  it('is unknown while the database is away, and heard of afterwards', async () => {
    await using t = await openCase();
    t.proxy.breakAt('COMMIT', 'silence');
    const changed = change(t.services);
    const failed = assert.rejects(changed, CommitUnknown);
    await waitUntil(() => saved(t.other), { what: 'the change to be saved' });
    t.proxy.refuse();
    await failed;
    assert.deepEqual(t.heard, []);

    t.proxy.restore();

    await waitUntil(() => t.heard.length > 0, { what: 'the event' });
    await sleep(50);
    assert.deepEqual(t.heard, ['settings.changed']);
    const { memoryTokens } = await t.services.settings.get('swarm');
    assert.equal(memoryTokens, AFTER);
  });
});
