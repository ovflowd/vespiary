import assert from 'node:assert/strict';
import { once } from 'node:events';
import { after, before, describe, it } from 'node:test';

import { WebSocket } from 'ws';

import { createLogger } from '#core/logger.mjs';
import { VERSION } from '#core/version.mjs';
import { TEST_TUNNEL_PING_MS } from '#test/constants.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { waitUntil } from '#test/wait.mjs';

import {
  TUNNEL_CALL_KEYS,
  TUNNEL_DISCONNECT_HISTORY,
  TUNNEL_LATENCY_SAMPLES,
  TUNNEL_RETRY_MAX_MS,
  TUNNEL_RETRY_MIN_MS,
  TUNNEL_SILENCE_MS,
} from '../../constants.mjs';
import { createClusterModule } from '../../index.mjs';
import { createRemoteQueueClient } from '../../remote-queue.mjs';
import {
  bareUrl,
  failureOf,
  clientState,
  silenceOf,
  timingsOf,
} from '../client-state.mjs';
import { createTunnelClient } from '../client.mjs';
import { tunnelUrl } from '../connect.mjs';
import { hubState, nextPingIn, statsOf } from '../hub-state.mjs';
import { getTunnelHub } from '../hub.mjs';
import { closeReason, createLinkStats, OTHER_KEY } from '../stats.mjs';
import { createTraffic } from '../traffic.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */
/** @import { ClientTimings, NodeTunnel, TunnelHub } from '../../types.d.ts' */

const silent = createLogger({ level: 'silent' });

/**
 * A clock the test moves by hand.
 *
 * @param {number} [start]
 * @returns {{ now: () => number; advance: (ms: number) => void; }}
 */
const manualClock = (start = 1_000_000) => {
  let now = start;

  return {
    now: () => now,
    /** @param {number} ms */
    advance: ms => {
      now += ms;
    },
  };
};

describe('tunnel stats', () => {
  it('expires traffic from each window independently', () => {
    const clock = manualClock();
    const traffic = createTraffic(clock);
    traffic.count('calls', 'health', 'timeout');
    traffic.frame('in', 123);
    clock.advance(3600000);
    traffic.count('requests', 'GET /cluster/info', 'failed');
    assert.equal(traffic.view().startedAt, 1_000_000);
    assert.equal(traffic.view().hour.total, 1);
    assert.equal(traffic.view().day.errors, 2);
    assert.equal(traffic.view().day.bytesIn, 123);
    clock.advance(86400000);
    assert.equal(traffic.view().day.total, 0);
    assert.equal(traffic.view().week.total, 2);
    clock.advance(7 * 86400000);
    assert.equal(traffic.view().week.total, 0);
  });

  it('aligns completion counts and measures latency across minute buckets', () => {
    const clock = manualClock();
    const traffic = createTraffic(clock);
    for (const ms of [90, 10, 20]) {
      clock.advance(180000);
      traffic.count('calls', 'health', ms === 90 ? 'timeout' : 'ok', {
        ms,
        bytesIn: 12,
        bytesOut: 32,
      });
    }
    const { hour, day, week } = traffic.view();
    for (const window of [hour, day, week]) {
      const entry = window.calls.health;
      assert.equal(entry.lastSeen, clock.now());
      assert.equal(entry.p50Ms, 20);
      assert.equal(entry.p95Ms, 90);
      assert.equal(entry.bytesIn, 36);
      assert.equal(entry.bytesOut, 96);
      assert.equal(entry.timedOut, 1);
      assert.equal(
        entry.series.reduce((a, b) => a + b, 0),
        3
      );
    }
    assert.deepEqual(hour.calls.health.series.slice(-4), [0, 1, 1, 1]);
  });

  it('reports the listening endpoint before any satellite joins', async t => {
    const daemon = await startTestDaemon({ modules: [createClusterModule()] });
    t.after(() => daemon.stop());
    const response = await daemon.adminFetch('/api/v1/cluster/tunnel');
    const summary = await response.json();
    assert.equal(response.status, 200);
    assert.equal(summary.listening, true);
    assert.equal(summary.connected, 0);
    assert.deepEqual(summary.satellites, []);
    assert.match(summary.url, /^ws:.*\/api\/v1\/cluster\/tunnel$/);
    assert.equal(summary.traffic.day.total, 0);
  });

  it('keeps a rolling window of round trips', () => {
    const stats = createLinkStats(manualClock());

    assert.deepEqual(stats.view().latency, {
      lastMs: null,
      avgMs: null,
      p95Ms: null,
      samples: 0,
    });

    for (let ms = 1; ms <= TUNNEL_LATENCY_SAMPLES + 10; ms += 1) {
      stats.roundTrip(ms);
    }

    const { latency } = stats.view();
    const oldest = 11;
    const newest = TUNNEL_LATENCY_SAMPLES + 10;

    assert.equal(latency.samples, TUNNEL_LATENCY_SAMPLES);
    assert.equal(latency.lastMs, newest);
    assert.equal(latency.avgMs, Math.round((oldest + newest) / 2));
    assert.equal(latency.p95Ms, newest - 2, 'nearest rank of 40 samples');
  });

  it('keeps the last disconnects, newest first, with how long each was up', () => {
    const clock = manualClock();
    const stats = createLinkStats(clock);

    for (let n = 0; n < TUNNEL_DISCONNECT_HISTORY + 5; n += 1) {
      const since = clock.now();

      stats.connected();
      clock.advance(1000);
      stats.disconnected({ reason: `r${n}`, code: 1006, since });
    }

    stats.disconnected({ reason: 'no-hello', code: 4003 });

    const view = stats.view();

    assert.equal(view.connects, TUNNEL_DISCONNECT_HISTORY + 5);
    assert.equal(view.reconnects, TUNNEL_DISCONNECT_HISTORY + 4);
    assert.equal(view.disconnects.length, TUNNEL_DISCONNECT_HISTORY);
    assert.deepEqual(view.disconnects[0], {
      at: clock.now(),
      reason: 'no-hello',
      code: 4003,
      upMs: null,
    });
    assert.equal(
      view.disconnects[1].reason,
      `r${TUNNEL_DISCONNECT_HISTORY + 4}`
    );
    assert.equal(view.disconnects[1].upMs, 1000);
  });

  it('counts calls by key, sharing one row past the bound', () => {
    const stats = createLinkStats(manualClock());

    stats.count('calls', 'health', 'ok');
    stats.count('calls', 'health', 'failed');
    stats.count('calls', 'health', 'timeout');

    for (let n = 0; n < TUNNEL_CALL_KEYS + 20; n += 1) {
      stats.count('requests', `POST /p${n}`, 'ok');
    }

    const view = stats.view();

    assert.deepEqual(view.calls.health, { total: 3, failed: 1, timedOut: 1 });
    assert.equal(Object.keys(view.requests).length, TUNNEL_CALL_KEYS);
    assert.equal(view.requests[OTHER_KEY].total, 21);
  });

  it('counts frames and bytes each way and hands out copies', () => {
    const stats = createLinkStats(manualClock());

    stats.frame('in', 10);
    stats.frame('in', 5);
    stats.frame('out', 7);

    const view = stats.view();

    assert.deepEqual(view.traffic, {
      messagesIn: 2,
      messagesOut: 1,
      bytesIn: 15,
      bytesOut: 7,
    });
    view.traffic.bytesIn = 0;
    assert.equal(stats.view().traffic.bytesIn, 15);
  });

  it('strips credentials from tunnel errors before clipping', () => {
    const failure = failureOf(
      new Error(
        'wss://user:hidden@primary.example.com/path?token=hidden Bearer hidden'
      )
    );
    assert.doesNotMatch(String(failure?.message), /hidden/);
  });

  it('names close codes and never keeps the peer’s own text', () => {
    assert.equal(closeReason(4000), 'replaced');
    assert.equal(closeReason(4001), 'revoked');
    assert.equal(closeReason(1006), 'dropped');
    assert.equal(closeReason(4999), 'closed');
    assert.equal(
      bareUrl(
        'https://user@example.org:dummy @secret@primary.example.com/x?key=hidden#secret'
      ),
      'https://primary.example.com/x'
    );
  });
});

/**
 * A health handler that answers at once.
 *
 * @returns {Promise<any>} The answer
 */
const healthy = async () => ({
  ok: true,
  version: VERSION,
  uptimeMs: 1,
  time: 1,
});

/** Handlers for a node that answers only the base ops. */
const HANDLERS = {
  health: healthy,
  status: async () => ({}),
  logs: async () => ({ text: '' }),
};

/**
 * Timings as a satellite's settings would give them.
 *
 * @returns {Promise<ClientTimings>} The timings
 */
const readTimings = async () => ({
  silenceMs: 90_000,
  retryMinMs: 5000,
  retryMaxMs: 30_000,
});

/**
 * Opens a raw tunnel as a node and waits for the primary's welcome.
 *
 * @param {string} primaryUrl - The primary
 * @param {{ token: string, nodeId: string, session: string, answerPing?: () => boolean }}
 * node - Who connects, and whether it answers pings
 * @returns {Promise<WebSocket>} The open tunnel
 */
const rawTunnel = async (
  primaryUrl,
  { token, nodeId, session, answerPing }
) => {
  const ws = new WebSocket(tunnelUrl(primaryUrl), {
    headers: { authorization: `Bearer ${token}`, 'x-vespiary-node': nodeId },
    autoPong: !answerPing,
  });
  if (answerPing) {
    ws.on('ping', data => {
      if (answerPing()) {
        ws.pong(data);
      }
    });
  }

  await once(ws, 'open');

  const welcome = once(ws, 'message');

  ws.send(JSON.stringify({ type: 'hello', session, version: VERSION }));
  await welcome;

  return ws;
};

describe('tunnel timings', () => {
  it('never lets a satellite wait less than three of the primary’s pings', () => {
    const state = clientState('ws://primary.example.com/t', 'token');

    assert.equal(silenceOf(state), TUNNEL_SILENCE_MS, 'before a welcome');

    state.pingMs = 20_000;
    assert.equal(silenceOf(state), 60_000);

    state.pingMs = 5000;
    assert.equal(silenceOf(state), TUNNEL_SILENCE_MS);
  });

  it('takes the timings start was given over the settings, and the defaults over a failed read', async () => {
    const base = { nodeId: 'n', log: silent, handlers: HANDLERS };
    const given = await timingsOf({
      ...base,
      retryMinMs: 10,
      timings: readTimings,
    });
    const unread = await timingsOf({
      ...base,
      timings: async () => {
        throw new Error('no store');
      },
    });

    assert.deepEqual(given, {
      silenceMs: 90_000,
      retryMinMs: 10,
      retryMaxMs: 30_000,
    });
    assert.deepEqual(unread, {
      silenceMs: TUNNEL_SILENCE_MS,
      retryMinMs: TUNNEL_RETRY_MIN_MS,
      retryMaxMs: TUNNEL_RETRY_MAX_MS,
    });
  });

  it('pings no open tunnel less often than its welcome said', () => {
    const state = hubState(
      /** @type {any} */ ({ log: silent, clock: manualClock() }),
      { inject: async () => /** @type {any} */ ({}), pingMs: 20_000 }
    );

    assert.equal(nextPingIn(state), 20_000);
    state.tunnels.set('a', /** @type {NodeTunnel} */ ({ pingMs: 15_000 }));
    assert.equal(nextPingIn(state), 15_000, 'until it reconnects');
  });

  it('counts pending calls once after eviction and on shutdown', async () => {
    const state = hubState(
      /** @type {any} */ ({ log: silent, clock: manualClock() }),
      { inject: async () => /** @type {any} */ ({}) }
    );
    statsOf(state, 'old', 1);
    const answered = state.calls.call('old', 'health', {});
    const pending = state.calls.call('old', 'status', {});
    statsOf(state, 'new', 1);
    assert.equal(state.stats.has('old'), false);
    state.calls.settle('old', {
      id: 1,
      ok: true,
      result: { ok: true, version: VERSION, uptimeMs: 1, time: 1 },
    });
    await answered;
    state.calls.rejectAll(new Error('shutdown'));
    await assert.rejects(pending, /shutdown/);
    const { hour, day } = state.traffic.view();
    for (const window of [hour, day]) {
      assert.equal(window.total, 2);
      assert.equal(window.errors, 1);
      assert.equal(window.calls.health?.total, 1);
      assert.equal(window.calls.status?.failed, 1);
    }
  });

  it('forgets the down node quiet the longest past the bound, never a connected one', () => {
    const clock = manualClock();
    const state = hubState(
      /** @type {any} */ ({ log: silent, clock }),
      {
        inject: async () => /** @type {any} */ ({}),
      }
    );
    const up = statsOf(state, 'up', 2);

    state.tunnels.set('up', /** @type {NodeTunnel} */ ({ pingMs: 1 }));
    clock.advance(1000);
    statsOf(state, 'down', 2);
    clock.advance(1000);
    statsOf(state, 'new', 2);

    assert.deepEqual([...state.stats.keys()], ['up', 'new']);
    assert.equal(state.stats.get('up'), up);

    statsOf(state, 'newer', 2);
    assert.deepEqual([...state.stats.keys()], ['up', 'newer']);
  });
});

describe('tunnel status', () => {
  /** @type {TestDaemon} */
  let primary;
  /** @type {TunnelHub} */
  let hub;
  /** @type {string} */
  let token;

  before(async () => {
    primary = await startTestDaemon({
      modules: [
        createClusterModule({ tunnel: { pingMs: TEST_TUNNEL_PING_MS } }),
      ],
    });
    hub = /** @type {TunnelHub} */ (getTunnelHub(primary.daemon.ctx));

    const created = await primary.services.tokens.create({
      label: 'status',
      role: 'node',
    });

    token = created.token;
    await createRemoteQueueClient({ primaryUrl: primary.url, token }).join({
      nodeId: 'n_status',
      name: 'status',
      labels: [],
      capacity: 1,
      version: VERSION,
    });
  });

  after(async () => {
    await primary.stop();
  });

  it('shows both ends of a tunnel to owners, without tokens or payloads', async t => {
    await primary.services.settings.update('cluster', {
      tunnel: { graceSec: 0, callTimeoutSec: 20 },
    });

    const tunnel = createTunnelClient({ primaryUrl: primary.url, token });
    const client = createRemoteQueueClient({
      primaryUrl: primary.url,
      token,
      tunnel,
    });

    tunnel.start({
      nodeId: 'n_status',
      log: silent,
      retryMinMs: 20,
      handlers: {
        health: async () => ({
          ok: true,
          version: VERSION,
          uptimeMs: 1,
          time: 1,
        }),
        status: async () => ({}),
        logs: async () => ({ text: '' }),
      },
    });
    t.after(() => tunnel.stop());
    // The hub registers the tunnel before the node reads its welcome; until
    // then the node's calls still go over HTTPS.
    await waitUntil(() => hub.connected('n_status') && tunnel.connected(), {
      what: 'both ends of the tunnel',
    });
    await client.info();
    await hub.call('n_status', 'health');
    await waitUntil(
      async () => {
        const view = await hub.stats('n_status');

        return view.latency.samples >= 2;
      },
      { what: 'round trips' }
    );

    const response = await primary.adminFetch('/api/v1/nodes/n_status/tunnel');
    const text = await response.text();
    const view = JSON.parse(text);

    assert.equal(response.status, 200);
    assert.equal(text.includes(token), false, 'no token');
    assert.equal(view.state, 'connected');
    assert.equal(view.version, VERSION);
    assert.ok(view.remoteAddress);
    assert.ok(view.heartbeat.lastPongAt);
    assert.equal(view.timings.callTimeoutMs, 20_000, 'from the settings');
    assert.equal(
      view.timings.pingMs,
      TEST_TUNNEL_PING_MS,
      'the hub’s own wins'
    );
    assert.deepEqual(view.calls.health, { total: 1, failed: 0, timedOut: 0 });
    assert.equal(view.requests['GET /cluster/info'].total, 1);
    assert.ok(view.traffic.bytesIn > 0 && view.traffic.bytesOut > 0);
    assert.equal(hub.info('n_status').state, 'connected');
    assert.ok(hub.info('n_status').latencyMs !== null);

    const result = await primary.adminFetch('/api/v1/cluster/tunnel');
    const summary = await result.json();
    assert.equal(summary.connected, 1);
    assert.equal(summary.satellites[0].state, 'connected');
    assert.equal(summary.events[0].event, 'connected');
    assert.equal(summary.traffic.hour.calls.health.total, 1);
    for (const entry of [
      summary.traffic.hour.calls.health,
      summary.traffic.day.requests['GET /cluster/info'],
    ]) {
      assert.ok(entry.bytesIn > 0 && entry.bytesOut > 0);
      assert.equal(typeof entry.p95Ms, 'number');
    }
    assert.equal(summary.traffic.day.requests['GET /cluster/info'].total, 1);
    assert.equal(JSON.stringify(summary).includes(token), false);
    const own = tunnel.stats();

    assert.equal(own.state, 'connected');
    assert.equal(own.primary.startsWith('ws://'), true);
    assert.equal(own.heartbeat.pingMs, TEST_TUNNEL_PING_MS);
    assert.ok(own.heartbeat.lastPingAt);
    assert.equal(own.calls.health.total, 1);
    assert.equal(own.requests['GET /cluster/info'].total, 1);
    assert.equal(JSON.stringify(own).includes(token), false);

    await tunnel.stop();
    await waitUntil(() => !hub.connected('n_status'), { what: 'the drop' });

    const down = await hub.stats('n_status');

    assert.equal(down.state, 'down', 'no grace with graceSec 0');
    assert.ok(down.downSince);
    assert.equal(down.disconnects[0].reason, 'closed');
    assert.equal(down.disconnects[0].code, 1000);
    assert.equal(tunnel.stats().state, 'stopped');
    assert.equal(tunnel.stats().disconnects[0].reason, 'stopped');
  });

  it('accepts a pong delayed by primary work without recording the delay', async () => {
    const initial = await hub.stats('n_status');
    const blocker = new Int32Array(new SharedArrayBuffer(4));
    let busy = true;
    const ws = await rawTunnel(primary.url, {
      token,
      nodeId: 'n_status',
      session: 'session-busy',
      answerPing: () => {
        if (busy) {
          Atomics.wait(blocker, 0, 0, 30);
        }
        return true;
      },
    });
    try {
      await waitUntil(
        async () => {
          const view = await hub.stats('n_status');
          return view.heartbeat.lastPongAt !== null;
        },
        { what: 'pong while busy' }
      );
      const view = await hub.stats('n_status');
      assert.equal(view.latency.samples, initial.latency.samples);
      assert.ok(hub.connected('n_status'));

      busy = false;
      await waitUntil(
        async () => {
          const clean = await hub.stats('n_status');
          return clean.latency.samples > initial.latency.samples;
        },
        { what: 'clean round trip' }
      );
    } finally {
      const closed = once(ws, 'close');
      ws.close();
      await closed;
    }
  });

  it('records a replaced tunnel and one that stops answering pings', async t => {
    const first = await rawTunnel(primary.url, {
      token,
      nodeId: 'n_status',
      session: 'session-first',
    });

    t.after(() => first.terminate());

    const closedFirst = once(first, 'close');
    const resumed = await rawTunnel(primary.url, {
      token,
      nodeId: 'n_status',
      session: 'session-first',
    });

    t.after(() => resumed.terminate());

    let answerPing = true;
    const second = await rawTunnel(primary.url, {
      token,
      nodeId: 'n_status',
      session: 'session-second',
      answerPing: () => answerPing,
    });

    t.after(() => second.terminate());

    const closedSecond = once(second, 'close');

    await closedFirst;
    await waitUntil(
      async () => {
        const view = await hub.stats('n_status');
        return view.disconnects[0]?.reason === 'replaced';
      },
      { what: 'the primary to record the replacement' }
    );
    answerPing = false;
    await waitUntil(
      async () => {
        const view = await hub.stats('n_status');

        return (
          view.disconnects.some(entry => entry.reason === 'missed-pong') &&
          view.disconnects.some(entry => entry.reason === 'replaced')
        );
      },
      { what: 'the replacement and missed pong' }
    );

    const { disconnects } = await hub.stats('n_status');
    assert.equal(
      disconnects.find(entry => entry.reason === 'replaced')?.code,
      4000
    );
    const result = await primary.adminFetch('/api/v1/cluster/tunnel');
    const summary = await result.json();
    assert.equal(summary.connected, 0);
    assert.ok(summary.satellites[0].lastReconnect);
    assert.ok(
      summary.events.some(
        (/** @type {{event:string,reason:string}} */ entry) =>
          entry.event === 'disconnected' && entry.reason === 'missed-pong'
      )
    );
    const response = await primary.adminFetch(
      '/api/v1/cluster/tunnel/sessions?node=n_status&limit=3'
    );
    const page = await response.json();
    assert.deepEqual(
      page.sessions.map((/** @type {{reason:string}} */ row) => row.reason),
      ['heartbeat timeout', 'node restarted', 'network lost']
    );
    assert.equal(page.more, true);
    assert.equal(page.sessions[0].firstConnection, false);
    assert.ok(summary.trackedSince <= page.sessions[0].connectedAt);
    await closedSecond;
    assert.equal(second.readyState, WebSocket.CLOSED);
  });

  it('restricts both tunnel views to owners and per-node stats to satellites', async () => {
    const observer = await primary.services.tokens.create({
      label: 'watcher',
      role: 'observer',
    });
    const refused = await primary.httpFetch('/api/v1/nodes/n_status/tunnel', {
      token: observer.token,
    });

    assert.equal(refused.status, 403);

    const self = await primary.adminFetch(
      `/api/v1/nodes/${primary.daemon.ctx.nodeId}/tunnel`
    );

    assert.equal(self.status, 409, 'a standalone node keeps no tunnel');

    const denied = await primary.httpFetch('/api/v1/cluster/tunnel', {
      token: observer.token,
    });
    assert.equal(denied.status, 403);
    const history = await primary.httpFetch('/api/v1/cluster/tunnel/sessions', {
      token: observer.token,
    });
    assert.equal(history.status, 403);

    const missing = await primary.adminFetch('/api/v1/nodes/n_nope/tunnel');

    assert.equal(missing.status, 404);
  });

  it('flushes active sessions before the hub stops', async t => {
    const socket = await rawTunnel(primary.url, {
      token,
      nodeId: 'n_status',
      session: 'shutdown-test',
    });
    t.after(() => socket.terminate());
    await hub.close();
    const page = await primary.services.tunnelSessions.page({
      node: 'n_status',
      hours: 0,
      limit: 1,
      offset: 0,
    });
    assert.equal(page.sessions[0].reason, 'primary restarted');
    assert.ok(page.sessions[0].disconnectedAt);
  });
});

describe('tunnel settings', () => {
  /** @type {TestDaemon} */
  let primary;

  before(async () => {
    primary = await startTestDaemon({ modules: [createClusterModule()] });
  });

  after(async () => {
    await primary.stop();
  });

  it('takes the primary’s ping and the satellite’s backoff from cluster.tunnel', async t => {
    const hub = /** @type {TunnelHub} */ (getTunnelHub(primary.daemon.ctx));
    const { token } = await primary.services.tokens.create({
      label: 'settings',
      role: 'node',
    });

    await createRemoteQueueClient({ primaryUrl: primary.url, token }).join({
      nodeId: 'n_settings',
      name: 'settings',
      labels: [],
      capacity: 1,
      version: VERSION,
    });
    await primary.services.settings.update('cluster', {
      tunnel: { pingSec: 10, callTimeoutSec: 30, graceSec: 5 },
    });

    const view = await hub.stats('n_settings');

    assert.deepEqual(view.timings, {
      pingMs: 10_000,
      graceMs: 5000,
      callTimeoutMs: 30_000,
    });
    assert.equal(view.version, null, 'not seen yet');

    const asked = Date.now();

    await waitUntil(() => Date.now() > asked, { what: 'the clock to move' });

    const again = await hub.stats('n_settings');

    assert.equal(
      again.trackedSince,
      view.trackedSince,
      'counted from the hub’s start, not each request'
    );

    const tunnel = createTunnelClient({ primaryUrl: primary.url, token });

    t.after(() => tunnel.stop());
    assert.equal(tunnel.stats().state, 'waiting', 'before the node joins');

    tunnel.start({
      nodeId: 'n_settings',
      log: silent,
      handlers: HANDLERS,
      timings: async () => ({
        silenceMs: 20_000,
        retryMinMs: 1000,
        retryMaxMs: 10_000,
      }),
    });
    await waitUntil(() => hub.connected('n_settings') && tunnel.connected(), {
      what: 'both ends of the tunnel',
    });

    const own = tunnel.stats();

    assert.equal(own.heartbeat.pingMs, 10_000, 'from the welcome');
    assert.equal(own.heartbeat.silenceMs, 30_000, 'three pings, over 20 s');
    assert.equal(own.retry.minMs, 1000);
    assert.equal(own.retry.maxMs, 10_000);

    await tunnel.stop();
  });
});
