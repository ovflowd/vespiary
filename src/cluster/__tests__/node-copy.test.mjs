/** @import { TestContext } from 'node:test' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { TestDaemon, TestServices } from '#test/types.d.ts' */
/** @import { RemoteQueueClient } from '../types.d.ts' */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { HOUR_MS } from '#core/constants.mjs';
import { createLogger } from '#core/logger.mjs';
import { VERSION } from '#core/version.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { createTestServices } from '#test/services.mjs';
import { waitUntil } from '#test/wait.mjs';

import { cli } from '../../cli/__tests__/fixtures/cli.mjs';
import {
  COPY_EVERY_BEATS,
  COPY_MAX_AGE_MS,
  COPY_STALE_MS,
  KV_COPY_KEY,
  KV_NAMESPACE,
  NODE_COPY_FEATURE,
} from '../constants.mjs';
import { expireCopy, followCopy, heldCopy } from '../follow-copy.mjs';
import { createClusterModule } from '../index.mjs';
import { getRemoteQueue } from '../queue.mjs';
import { createRemoteQueueClient } from '../remote-queue.mjs';
import { nodeFrame } from '../tunnel/protocol.mjs';
import { createNodeToken } from './node-token.mjs';

const PRIMARY = 'https://primary.test';
const DIGEST = 'a'.repeat(64);
const log = createLogger({ level: 'silent' });

/** @param {string} title - Of its only job
 * @returns {Record<string, any>} A copy as a primary sends it */
const copyOf = title => ({
  projects: [{ id: 'p_1', name: 'demo' }],
  jobs: [
    {
      id: 'j_1',
      projectId: 'p_1',
      title,
      kind: 'work',
      state: 'running',
      priority: 0,
      here: true,
    },
  ],
  cut: false,
});

/**
 * @typedef {Pick<TestServices, 'services' | 'clock'> & {
 *   ctx: ModuleContext,
 *   primary: { features: string[], answer: (have?: string) => unknown, asked: (string | undefined)[] },
 *   client: RemoteQueueClient,
 *   ask: () => Promise<void>,
 *   row: () => Promise<any>,
 *   held: () => ReturnType<typeof heldCopy>,
 *   title: () => Promise<string | undefined>,
 * }} Side
 */

/** A satellite's side alone, with a primary that answers as told.
 * @param {TestContext} t - Cleanup
 * @returns {Promise<Side>} The node, its stand-in primary and ways to look */
const satelliteSide = async t => {
  const fixture = await createTestServices();
  t.after(() => fixture.cleanup());
  const { services, store, clock } = fixture;
  const ctx = /** @type {ModuleContext} */ (
    /** @type {unknown} */ ({ config: {}, services, clock, log })
  );
  const primary = {
    features: [NODE_COPY_FEATURE],
    /** @type {(have?: string) => unknown} */
    answer: () => ({ digest: DIGEST, copy: copyOf('one') }),
    /** @type {(string | undefined)[]} */
    asked: [],
  };
  const client = /** @type {RemoteQueueClient} */ (
    /** @type {unknown} */ ({
      baseUrl: PRIMARY,
      supports: (/** @type {string} */ f) => primary.features.includes(f),
      copy: async (/** @type {string | undefined} */ have) => {
        primary.asked.push(have);

        return primary.answer(have);
      },
    })
  );
  /**
   * Heartbeats until the node has asked once more.
   *
   * @returns {Promise<void>}
   */
  const ask = async () => {
    const before = primary.asked.length;
    for (let i = 0; i < COPY_EVERY_BEATS; i += 1) {
      await followCopy(ctx, client, log);
      if (primary.asked.length > before) {
        return;
      }
    }
  };
  /** @returns {Promise<any>} The row, as stored */
  const row = () =>
    store.get('SELECT * FROM kv WHERE namespace = ? AND key = ?', [
      KV_NAMESPACE,
      KV_COPY_KEY,
    ]);
  const held = () => heldCopy(ctx, PRIMARY);
  const title = async () => {
    const found = await held();

    return found?.copy.jobs[0]?.title;
  };

  return { ctx, services, clock, primary, client, ask, row, held, title };
};

describe('what a satellite keeps', () => {
  it('asks with every fourth heartbeat, and writes only what changed', async t => {
    const { ctx, client, primary, clock, row, held } = await satelliteSide(t);
    for (let i = 0; i < 2 * COPY_EVERY_BEATS; i += 1) {
      await followCopy(ctx, client, log);
      primary.answer = () => ({ unchanged: true });
      clock.advance(1000);
    }
    assert.deepEqual(primary.asked, [undefined, DIGEST]);

    const stored = await row();
    const last = await held();
    assert.equal(
      last?.savedAt,
      last && clock.now() - 2 * COPY_EVERY_BEATS * 1000
    );
    assert.equal(
      last?.answeredAt,
      clock.now() - COPY_EVERY_BEATS * 1000,
      'an unchanged answer counts'
    );
    assert.equal(stored.updated_at, last?.savedAt);
  });

  it('does not ask a primary that has no such call', async t => {
    const { ask, primary, row } = await satelliteSide(t);
    primary.features = [];
    await ask();

    assert.deepEqual(primary.asked, []);
    const stored = await row();
    assert.equal(stored, undefined);
  });

  it('keeps the copy it has, and lets it age, on an answer it cannot read', async t => {
    const { ask, primary, clock, held } = await satelliteSide(t);
    await ask();
    const first = await held();
    const many = Array.from({ length: 251 }, () => copyOf('x').jobs[0]);
    const huge = Array.from({ length: 250 }, () => ({
      ...copyOf('x').jobs[0],
      id: '\u0001'.repeat(200),
      projectId: '\u0001'.repeat(200),
    }));
    const bad = [
      null,
      { digest: DIGEST },
      { digest: DIGEST, copy: { projects: [], jobs: many, cut: false } },
      { digest: DIGEST, copy: { projects: [], jobs: huge, cut: false } },
      { digest: DIGEST, copy: copyOf('y'.repeat(201)) },
    ];
    for (const answer of bad) {
      clock.advance(1000);
      primary.answer = () => answer;
      await ask();
      const now = await held();
      assert.deepEqual(now, first);
    }
    assert.equal(primary.asked.length, 1 + bad.length);
  });

  it('keeps none of what a newer primary adds', async t => {
    const { ask, primary, row } = await satelliteSide(t);
    const copy = copyOf('one');
    copy.jobs[0].prompt = 'secret';
    copy.projects[0].source = 'secret';
    primary.answer = () => ({ digest: DIGEST, copy, extra: 'secret' });
    await ask();

    const stored = await row();
    assert.ok(stored);
    assert.ok(!String(stored.value).includes('secret'));
  });

  it('deletes it when the primary refuses, and keeps it while it is away', async t => {
    for (const code of [
      'E_UNAUTHENTICATED',
      'E_FORBIDDEN',
      'E_NOT_FOUND',
      'E_UNAVAILABLE',
    ]) {
      const { ask, primary, title } = await satelliteSide(t);
      await ask();
      primary.answer = () => {
        throw Object.assign(new Error(code), { code });
      };
      await ask();

      const kept = await title();
      assert.equal(kept, code === 'E_UNAVAILABLE' ? 'one' : undefined, code);
    }
  });

  it('keeps after a restart what the primary confirmed lately', async t => {
    const { ctx, ask, primary, clock, held } = await satelliteSide(t);
    await ask();
    primary.answer = () => ({ unchanged: true });
    for (let hour = 0; hour < 30; hour += 2) {
      clock.advance(2 * HOUR_MS);
      await ask();
    }

    // What a new daemon knows: only the row.
    const restarted = /** @type {ModuleContext} */ ({ ...ctx, config: {} });
    const kept = await heldCopy(restarted, PRIMARY);
    assert.equal(kept?.copy.jobs[0]?.title, 'one');
    assert.equal(kept?.answeredAt, clock.now());

    const now = await held();
    assert.equal(now?.savedAt, clock.now());
  });

  it('deletes it a day after the last answer, and one of another primary', async t => {
    const { ctx, ask, clock, row, title } = await satelliteSide(t);
    await ask();
    clock.advance(COPY_MAX_AGE_MS);
    await expireCopy(ctx, PRIMARY, log);
    const before = await title();
    assert.equal(before, 'one');

    clock.advance(1);
    await expireCopy(ctx, PRIMARY, log);
    const expired = await row();
    assert.equal(expired, undefined);

    await ask();
    await expireCopy(ctx, 'https://other.test', log);
    const other = await row();
    assert.equal(other, undefined);
  });
});

/** A lead and a satellite daemon.
 * @param {TestContext} t - Cleanup
 * @param {'https' | 'tunnel'} transport - How the node calls
 * @returns {Promise<{ lead: TestDaemon, stop: () => Promise<void>, satellite: TestDaemon, tokenId: string, view: () => Promise<{ status: number, body: any }> }>}
 * Both, a way to stop the lead and the node's page */
const cluster = async (t, transport) => {
  const lead = await startTestDaemon({ modules: [createClusterModule()] });
  let stopped = false;
  /** Stops the lead, once. */
  const stop = async () => {
    if (!stopped) {
      stopped = true;
      await lead.stop();
    }
  };
  t.after(stop);
  // A path project stays on its own machine, so no node gets one.
  await lead.services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: 'https://git.invalid/demo.git',
  });
  const { id: tokenId, token } = await createNodeToken(lead, 'sat');
  const satellite = await startTestDaemon({
    env: {
      VESPIARY_CLUSTER_MODE: 'satellite',
      VESPIARY_PRIMARY_URL: lead.url,
      VESPIARY_NODE_TOKEN: token,
      VESPIARY_NODE_TRANSPORT: transport,
    },
    modules: [
      createClusterModule({ satellite: { intervalMs: 50, retryMinMs: 50 } }),
    ],
  });
  t.after(() => satellite.stop());
  /** @returns {Promise<{ status: number, body: any }>} The node's page */
  const view = async () => {
    const response = await satellite.adminFetch('/api/v1/cluster/primary-view');
    const body = await response.json();

    return { status: response.status, body };
  };

  return { lead, stop, satellite, tokenId, view };
};

for (const transport of /** @type {const} */ (['https', 'tunnel'])) {
  it(`shows a satellite its job while the primary is away, over ${transport}`, async t => {
    const { lead, stop, satellite, view } = await cluster(t, transport);
    const queue = getRemoteQueue(satellite.daemon.ctx);
    assert.ok(queue);
    await waitUntil(async () => {
      const nodes = await lead.services.nodes.list();

      return (
        nodes.some(node => node.id === satellite.daemon.ctx.nodeId) &&
        (transport === 'https' || queue.tunnel?.connected())
      );
    });
    const job = await lead.services.queue.enqueue(
      { project: 'demo', title: 'seen from afar', prompt: 'p' },
      { by: 'test' }
    );
    const leased = await queue.lease({
      nodeId: satellite.daemon.ctx.nodeId,
      capacity: 1,
    });
    assert.equal(leased?.id, job.id);

    await waitUntil(async () => {
      const page = await view();

      return page.body.copy?.jobs.length === 1;
    });
    await stop();
    const away = await view();

    assert.equal(away.status, 200);
    assert.equal(away.body.copy.jobs[0].title, 'seen from afar');
    assert.equal(away.body.stale, false);
    assert.ok(away.body.answeredAt);

    const shown = await cli(['nodes', 'primary'], {
      env: { VESPIARY_SOCKET: satellite.socket },
      cwd: satellite.home,
    });
    assert.equal(shown.code, 0, shown.stderr);
    assert.match(shown.stdout, /demo\s+seen from afar\s+leased/);

    // Read only: the id is no job of this node.
    const open = await satellite.adminFetch(`/api/v1/jobs/${job.id}`);
    assert.equal(open.status, 404);

    for (const role of /** @type {const} */ ([
      'agent',
      'observer',
      'orchestrator',
    ])) {
      const other = await satellite.services.tokens.create({
        label: role,
        role,
      });
      const refused = await satellite.httpFetch(
        '/api/v1/cluster/primary-view',
        { token: other.token }
      );
      assert.equal(refused.status, 403, role);
    }
  });
}

it('says the copy is stale after a few silent minutes', async t => {
  const { lead, stop, satellite, view } = await cluster(t, 'https');
  await waitUntil(async () => {
    const page = await view();

    return page.body.copy !== null;
  });
  await stop();
  const { ctx } = satellite.daemon;
  const now = ctx.clock.now;
  t.mock.method(ctx.clock, 'now', () => now() + COPY_STALE_MS + 1000);
  const page = await view();

  assert.equal(page.body.stale, true);
  assert.ok(lead);
});

it('deletes the copy a day into an outage, also when nobody looks', async t => {
  const { stop, satellite, view } = await cluster(t, 'https');
  await waitUntil(async () => {
    const page = await view();

    return page.body.copy !== null;
  });
  await stop();
  const { ctx } = satellite.daemon;
  const now = ctx.clock.now;
  t.mock.method(ctx.clock, 'now', () => now() + COPY_MAX_AGE_MS + 1000);

  await waitUntil(async () => {
    const row = await satellite.services.kv.get(KV_NAMESPACE, KV_COPY_KEY);

    return row === undefined;
  });
});

it('deletes the copy of a node whose token ended', async t => {
  const { lead, tokenId, view } = await cluster(t, 'https');
  await waitUntil(async () => {
    const page = await view();

    return page.body.copy !== null;
  });
  await lead.services.tokens.revoke(tokenId);

  await waitUntil(async () => {
    const page = await view();

    return page.body.copy === null;
  });
});

it('deletes a leftover copy on a node that has no primary', async t => {
  const daemon = await startTestDaemon();
  t.after(() => daemon.stop());
  await daemon.services.kv.set(KV_NAMESPACE, KV_COPY_KEY, { old: true });
  const module = createClusterModule();
  await module.start?.(daemon.daemon.ctx);
  await module.stop?.();

  const left = await daemon.services.kv.get(KV_NAMESPACE, KV_COPY_KEY);
  assert.equal(left, undefined);
});

it('gives the copy to a joined node only, and answers unchanged', async t => {
  const daemon = await startTestDaemon({ modules: [createClusterModule()] });
  t.after(() => daemon.stop());
  const { services } = daemon;
  const { id: tokenId, token } = await createNodeToken(daemon, 'sat');
  const client = createRemoteQueueClient({ primaryUrl: daemon.url, token });
  await client.join({ nodeId: 'n_copy', name: 'sat', version: VERSION });
  assert.equal(client.supports(NODE_COPY_FEATURE), true);

  const first = /** @type {any} */ (await client.copy());
  assert.deepEqual(first.copy, { projects: [], jobs: [], cut: false });
  const same = await client.copy(first.digest);
  assert.deepEqual(same, { unchanged: true });

  /** @param {string} bearer - A token
   * @returns {Promise<number>} The status of asking for a copy */
  const ask = async bearer => {
    const response = await daemon.httpFetch('/api/v1/cluster/copy', {
      method: 'POST',
      token: bearer,
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });

    return response.status;
  };
  for (const role of /** @type {const} */ (['agent', 'observer', 'operator'])) {
    const other = await services.tokens.create({ label: role, role });
    const status = await ask(other.token);
    assert.equal(status, 403, role);
  }
  const unjoined = await createNodeToken(daemon, 'new');
  const refused = await ask(unjoined.token);
  assert.equal(refused, 403);

  await services.tokens.revoke(tokenId);
  await assert.rejects(client.copy(), { code: 'E_UNAUTHENTICATED' });

  const own = await daemon.adminFetch('/api/v1/cluster/primary-view');
  assert.equal(own.status, 409);
});

it('is a call a node may make over its tunnel', () => {
  const frame = {
    type: 'request',
    id: 1,
    method: 'POST',
    path: '/cluster/copy',
    body: {},
  };

  assert.ok(nodeFrame.safeParse(frame).success);
});
