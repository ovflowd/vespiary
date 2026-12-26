import assert from 'node:assert/strict';
import { once } from 'node:events';
import { after, before, describe, it } from 'node:test';

import { WebSocket } from 'ws';

import { createClusterModule } from '#cluster/index.mjs';
import { createRemoteQueueClient } from '#cluster/remote-queue.mjs';
import { tunnelUrl } from '#cluster/tunnel/connect.mjs';
import { getTunnelHub } from '#cluster/tunnel/hub.mjs';
import { VERSION } from '#core/version.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { waitUntil } from '#test/wait.mjs';

import { KV_NAMESPACE } from '../constants.mjs';
import { registerJanitor, runOnce } from '../registry.mjs';
import { createJanitorModule } from '../schedule.mjs';

/** @import { Module } from '#src/types.d.ts' */
/** @import { TunnelHub } from '#cluster/types.d.ts' */
/** @import { TestDaemon } from '#test/types.d.ts' */
/** @import { JanitorReport } from '../types.d.ts' */

/**
 * A janitor that sees a disk this full and nothing in use.
 *
 * @param {number} usedPct - The disk's use
 * @returns {Module}
 */
const janitorAt = usedPct =>
  createJanitorModule({
    intervalMs: 0,
    deps: {
      busyPaths: async () => new Set(),
      diskUsage: async () => ({ usedPct, freeBytes: 2e9 }),
    },
  });

describe('janitor on another node', () => {
  /** @type {TestDaemon} */
  let primary;
  /** @type {TunnelHub} */
  let hub;

  before(async () => {
    primary = await startTestDaemon({
      modules: [
        createClusterModule({ tunnel: { graceMs: 5_000 } }),
        janitorAt(40),
      ],
    });
    hub = /** @type {TunnelHub} */ (getTunnelHub(primary.daemon.ctx));
  });

  after(async () => {
    await primary.stop();
  });

  /**
   * Joins a node the way a satellite does, with a fresh node token.
   *
   * @param {string} nodeId
   * @returns {Promise<string>} The token
   */
  const joined = async nodeId => {
    const { token } = await primary.services.tokens.create({
      label: nodeId,
      role: 'node',
    });
    await createRemoteQueueClient({ primaryUrl: primary.url, token }).join({
      nodeId,
      name: nodeId,
      labels: [],
      capacity: 1,
      version: VERSION,
    });
    return token;
  };

  it("reads and runs a satellite's janitor over its tunnel, for admins only, audited", async () => {
    const { token } = await primary.services.tokens.create({
      label: 'janitor-sat',
      role: 'node',
    });
    await using satellite = await startTestDaemon({
      env: {
        VESPIARY_CLUSTER_MODE: 'satellite',
        VESPIARY_PRIMARY_URL: primary.url,
        VESPIARY_NODE_TOKEN: token,
        VESPIARY_NODE_NAME: 'sat-disk',
      },
      modules: [
        createClusterModule({ satellite: { intervalMs: 50, retryMinMs: 50 } }),
        janitorAt(81),
      ],
    });
    const nodeId = satellite.daemon.ctx.nodeId;
    await waitUntil(() => hub.connected(nodeId), { what: 'the tunnel' });

    const status = await primary.adminFetch('/api/v1/cluster/status');
    const view = await status.json();
    const row = view.nodes.find(
      (/** @type {any} */ node) => node.id === nodeId
    );
    assert.ok(row.tunnel.ops.includes('janitor.run'), 'the node announced it');

    const empty = await primary.adminFetch(
      `/api/v1/janitor/report?node=${nodeId}`
    );
    const none = await empty.json();
    assert.deepEqual(none, { report: null });

    const { token: observer } = await primary.services.tokens.create({
      label: 'watcher',
      role: 'observer',
    });
    const refused = await primary.httpFetch('/api/v1/janitor/run', {
      method: 'POST',
      token: observer,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ node: nodeId, apply: true }),
    });
    assert.equal(refused.status, 403);
    const readable = await primary.httpFetch(
      `/api/v1/janitor/report?node=${nodeId}`,
      { token: observer }
    );
    assert.equal(readable.status, 200, 'readers see the report');

    const run = await primary.adminFetch('/api/v1/janitor/run', {
      method: 'POST',
      body: { node: nodeId, apply: true, full: true },
    });
    assert.equal(run.status, 200);
    /** @type {{ report: JanitorReport }} */
    const { report } = await run.json();
    assert.equal(report.nodeId, nodeId, 'the satellite ran it');
    assert.equal(report.level, 'pressure', "the satellite's own disk");
    assert.equal(report.apply, true);

    const kept = await satellite.services.kv.get(
      KV_NAMESPACE,
      `report:${nodeId}`
    );
    assert.equal(kept.at, report.at, 'the satellite keeps its report');
    const primaryKv = await primary.services.kv.get(
      KV_NAMESPACE,
      `report:${nodeId}`
    );
    assert.equal(
      primaryKv ?? null,
      null,
      "the primary's store holds none of it"
    );

    const again = await primary.adminFetch(
      '/api/v1/janitor/report?node=sat-disk'
    );
    const last = await again.json();
    assert.equal(last.report.at, report.at, 'a node by name too');

    const audits = await primary.services.audit.list({ action: 'janitor.run' });
    const audited = audits.find(entry => entry.target === nodeId);
    assert.ok(audited, 'the run is audited on the primary');
    assert.deepEqual(audited.data, { apply: true, full: true });
  });

  it('never sends a janitor call to a node too old to know it', async () => {
    const token = await joined('n_oldnode');
    const opened = new WebSocket(tunnelUrl(primary.url), {
      headers: {
        authorization: `Bearer ${token}`,
        'x-vespiary-node': 'n_oldnode',
      },
    });
    await once(opened, 'open');
    /** @type {any[]} */
    const frames = [];
    opened.on('message', data => frames.push(JSON.parse(String(data))));
    // A hello as 0.3.0-rc.1 sends it: no ops.
    opened.send(
      JSON.stringify({
        type: 'hello',
        session: 'old-session',
        version: '0.3.0-rc.1',
      })
    );
    await waitUntil(() => hub.connected('n_oldnode'), { what: 'the tunnel' });

    const status = await primary.adminFetch('/api/v1/cluster/status');
    const view = await status.json();
    const row = view.nodes.find(
      (/** @type {any} */ node) => node.id === 'n_oldnode'
    );
    assert.equal(row.tunnel.ops, null, 'an older node announces nothing');

    const read = await primary.adminFetch(
      '/api/v1/janitor/report?node=n_oldnode'
    );
    assert.equal(read.status, 409);
    const body = await read.json();
    assert.match(body.error.message, /0\.3\.0-rc\.1.*update it/);
    assert.deepEqual(
      frames.filter(frame => frame.type === 'call'),
      [],
      'nothing was sent that would close its tunnel'
    );
    assert.equal(opened.readyState, WebSocket.OPEN);
    opened.close();
  });

  it('says a satellite is offline when it has no tunnel here', async () => {
    await joined('n_asleep');
    const read = await primary.adminFetch(
      '/api/v1/janitor/report?node=n_asleep'
    );
    assert.equal(read.status, 503);
    const body = await read.json();
    assert.match(body.error.message, /n_asleep is offline/);
    const run = await primary.adminFetch('/api/v1/janitor/run', {
      method: 'POST',
      body: { node: 'n_asleep' },
    });
    assert.equal(run.status, 503);
    const cleanup = await primary.adminFetch('/api/v1/janitor/run', {
      method: 'POST',
      body: { node: 'n_asleep', apply: true },
    });
    assert.equal(cleanup.status, 503);
    const audits = await primary.services.audit.list({ action: 'janitor.run' });
    const failed = audits.find(entry => entry.target === 'n_asleep');
    assert.equal(failed?.data.apply, true, 'a failed cleanup is audited too');
    assert.match(String(failed?.data.error), /n_asleep is offline/);
    assert.equal(
      audits.filter(entry => entry.target === 'n_asleep').length,
      1,
      'a dry run is not audited'
    );
    const missing = await primary.adminFetch(
      '/api/v1/janitor/report?node=n_nosuchnode'
    );
    assert.equal(missing.status, 404);
  });

  it("reads a member's report from the shared store, and leaves its runs to it", async () => {
    await primary.services.nodes.register({
      id: 'n_member2',
      name: 'member-2',
      role: 'member',
      version: VERSION,
    });
    await primary.services.kv.set(KV_NAMESPACE, 'report:n_member2', {
      at: 1,
      nodeId: 'n_member2',
    });
    const read = await primary.adminFetch(
      '/api/v1/janitor/report?node=n_member2'
    );
    const body = await read.json();
    assert.equal(body.report.nodeId, 'n_member2');
    const run = await primary.adminFetch('/api/v1/janitor/run', {
      method: 'POST',
      body: { node: 'n_member2', apply: true },
    });
    assert.equal(run.status, 409);
    const refused = await run.json();
    assert.match(refused.error.message, /member-2 is a member/);
  });
});

describe('janitor runs the primary asks for', () => {
  it('runs one pass per run id, so a call resent after a drop is not a second pass', async () => {
    const ctx = { config: /** @type {any} */ ({}) };
    let passes = 0;
    registerJanitor(ctx, async request => {
      passes += 1;
      return /** @type {any} */ ({ at: passes, ...request });
    });
    const first = await runOnce(ctx, 'run-0001', { apply: true, full: false });
    const resent = await runOnce(ctx, 'run-0001', { apply: true, full: false });
    const next = await runOnce(ctx, 'run-0002', { apply: false, full: false });
    assert.equal(passes, 2);
    assert.equal(resent, first);
    assert.equal(next.at, 2);
    await assert.rejects(
      runOnce({ config: /** @type {any} */ ({}) }, 'run-0003', {
        apply: false,
        full: false,
      }),
      /**
       * @param {any} error
       * @returns {boolean}
       */ error => error.code === 'E_UNAVAILABLE'
    );
  });
});
