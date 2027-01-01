import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { KV_NODE_LIMITS } from '#config/node-limits.mjs';
import { VERSION } from '#core/version.mjs';
import { ownJobCapacity } from '#executor/capacity.mjs';
import { limitsInForce, limitsReport } from '#executor/node-limits.mjs';
import { expectJson, startTestDaemon } from '#test/daemon.mjs';
import { createExecutorHarness } from '#test/executor.mjs';

import { createClusterModule } from '../index.mjs';
import { getRemoteQueue } from '../queue.mjs';
import { createSatelliteAgent } from '../satellite.mjs';

/** @import { RemoteQueueClient } from '../types.d.ts' */

describe("a satellite's limits", () => {
  it('follow the primary from one heartbeat to the next, and report back', async t => {
    await using resources = new AsyncDisposableStack();
    const primary = await startTestDaemon({
      modules: [createClusterModule()],
    });
    resources.defer(() => primary.stop());
    const h = await createExecutorHarness();
    resources.defer(() => h.cleanup());
    const { token } = await primary.services.tokens.create({
      label: 'satellite',
      role: 'node',
    });
    Object.assign(h.ctx.config.cluster, {
      mode: 'satellite',
      nodeName: 'satellite',
      primaryUrl: primary.url,
      nodeToken: token,
      transport: 'https',
    });
    h.ctx.nodeId = 'n_satellite';
    await h.services.nodes.register({
      id: h.ctx.nodeId,
      name: 'satellite',
      role: 'satellite',
      version: VERSION,
    });
    const client = /** @type {RemoteQueueClient} */ (getRemoteQueue(h.ctx));
    const agent = createSatelliteAgent(h.ctx, { client });
    t.after(() => agent.stop());

    /** What the metrics sampling of a real node does. */
    const sample = async () => {
      const nodeLimits = await limitsReport(h.ctx);
      await h.services.nodes.heartbeat(h.ctx.nodeId, {
        stats: { memory: { total: 2 ** 36 }, cpu: { cores: 4 }, nodeLimits },
      });
    };
    /** @returns {Promise<any>} The satellite's card on the primary */
    const card = async () => {
      const response = await primary.adminFetch('/api/v1/cluster/status');
      const { nodes } = await expectJson(response, 200);

      return nodes.find((/** @type {any} */ node) => node.id === h.ctx.nodeId);
    };

    await sample();
    const joined = await agent.runOnce();
    assert.equal(joined, true);
    const put = await primary.adminFetch('/api/v1/nodes/n_satellite/limits', {
      method: 'PUT',
      body: { jobs: 7, maxTotal: '4G' },
    });
    await expectJson(put, 200);

    await agent.runOnce();
    const jobs = await ownJobCapacity(h.ctx);
    assert.equal(jobs.limit, 7);
    const inForce = await limitsInForce(h.ctx);
    assert.equal(inForce.memory.maxTotal, '4G');

    await sample();
    await agent.runOnce();
    const seen = await card();
    assert.deepEqual(seen.stats.nodeLimits.applied, {
      jobs: 7,
      maxTotal: '4G',
    });
    assert.equal(seen.jobCapacity.limit, 7);
    assert.equal(seen.jobCapacity.source, 'dashboard');

    const cleared = await primary.adminFetch(
      '/api/v1/nodes/n_satellite/limits',
      { method: 'PUT', body: {} }
    );
    await expectJson(cleared, 200);
    await agent.runOnce();
    const kept = await h.services.kv.get(KV_NODE_LIMITS, h.ctx.nodeId);
    assert.equal(kept, undefined);
  });
});
