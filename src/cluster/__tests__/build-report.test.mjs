import assert from 'node:assert/strict';
import { after, before, describe, it, mock } from 'node:test';

import * as build from '#core/build.mjs';
import { VERSION } from '#core/version.mjs';
import { waitUntil } from '#test/wait.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */

const ownBuild = mock.fn(build.ownBuild);
mock.module('#core/build.mjs', { namedExports: { ...build, ownBuild } });

// After the mock, since the daemon loads parts of the cluster module itself.
const { startTestDaemon } = await import('#test/daemon.mjs');
const { createProject } = await import('#test/services.mjs');
const { createClusterModule } = await import('../index.mjs');
const { createRemoteQueueClient } = await import('../remote-queue.mjs');

describe('build report', () => {
  /** @type {TestDaemon} */
  let primary;

  before(async () => {
    primary = await startTestDaemon({ modules: [createClusterModule()] });
    await createProject(primary.services, 'demo');
  });

  after(async () => {
    await primary.stop();
  });

  /**
   * @param {string} label
   * @returns {Promise<string>} The node's token.
   */
  const nodeToken = async label => {
    const created = await primary.services.tokens.create({
      label,
      role: 'node',
    });
    return created.token;
  };

  /**
   * What the primary says of a node's build.
   *
   * @param {string} id - The node
   * @returns {Promise<any>} The node, if listed
   */
  const viewed = async id => {
    const response = await primary.adminFetch('/api/v1/cluster/status');
    /** @type {any} */
    const body = await response.json();
    return body.nodes.find((/** @type {any} */ node) => node.id === id);
  };

  it('reads the code when the daemon starts, without waiting for it', async () => {
    ownBuild.mock.resetCalls();
    ownBuild.mock.mockImplementation(() => new Promise(() => {}));
    try {
      await using daemon = await startTestDaemon({
        modules: [createClusterModule()],
      });

      assert.ok(daemon.url);
      assert.equal(ownBuild.mock.callCount(), 1);
    } finally {
      ownBuild.mock.mockImplementation(build.ownBuild);
    }
  });

  it("has a satellite's heartbeat report the code it runs", async () => {
    const token = await nodeToken('same');
    await using satellite = await startTestDaemon({
      env: {
        VESPIARY_CLUSTER_MODE: 'satellite',
        VESPIARY_PRIMARY_URL: primary.url,
        VESPIARY_NODE_TOKEN: token,
        VESPIARY_NODE_NAME: 'same',
      },
      modules: [
        createClusterModule({ satellite: { intervalMs: 50, retryMinMs: 50 } }),
      ],
    });
    const { nodeId } = satellite.daemon.ctx;
    await waitUntil(async () => {
      const node = await viewed(nodeId);
      return typeof node?.stats?.build === 'string';
    });

    const own = await ownBuild();
    const node = await viewed(nodeId);
    assert.equal(node.build, own);
    assert.equal(node.sameBuild, true);
    assert.ok(node.jobCapacity.limit, 'next to the job limit');

    const response = await primary.adminFetch('/api/v1/cluster/info');
    /** @type {any} */
    const info = await response.json();
    assert.equal(info.build, own);
  });

  it('tells a node with other code apart and still leases to it', async () => {
    const token = await nodeToken('other');
    const client = createRemoteQueueClient({ primaryUrl: primary.url, token });
    await client.join({ nodeId: 'n_other', name: 'other', version: VERSION });

    await client.nodeHeartbeat({ stats: { cpu: { pct: 1 } } });
    const silent = await viewed('n_other');
    assert.equal(silent.sameBuild, null, 'an older satellite says nothing');

    await client.nodeHeartbeat({ stats: { build: '0123456789ab' } });
    const other = await viewed('n_other');
    assert.equal(other.version, VERSION);
    assert.equal(other.build, '0123456789ab');
    assert.equal(other.sameBuild, false);

    const job = await primary.services.queue.enqueue(
      { project: 'demo', title: 'any build', prompt: 'p' },
      { by: 'test' }
    );
    const leased = await client.lease({ capacity: 1 });
    assert.equal(leased?.id, job.id);
  });
});
