import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { createLogger } from '#core/logger.mjs';
import { VERSION } from '#core/version.mjs';
import { startDaemon } from '#src/daemon.mjs';
import { tempDaemonHome } from '#test/daemon-home.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { createProject } from '#test/services.mjs';

import { createClusterModule } from '../index.mjs';
import { createRemoteQueueClient } from '../remote-queue.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */
/** @import { RemoteQueueClient } from '../types.d.ts' */
/** @import { NodeInfo } from '../../services/models.d.ts' */
/** @import { PrimaryInfo } from '../types.d.ts' */
/** @import { Daemon } from '../../types.d.ts' */
/** @import { TokenRole } from '../../services/token-models.d.ts' */

/**
 * @param {RemoteQueueClient} client - A satellite
 * @param {string} nodeId - The id it joins as
 * @returns {Promise<{ node: NodeInfo; primary: PrimaryInfo; }>} The node and the primary as joined.
 */
const join = (client, nodeId) =>
  client.join({ nodeId, name: nodeId, version: VERSION });

/**
 * @param {Promise<unknown>} call - A call with a token that ended
 * @returns {Promise<void>} Settles once the call is refused.
 */
const refusesToken = call =>
  assert.rejects(call, { code: 'E_UNAUTHENTICATED' });

describe('a removed node', () => {
  /** @type {TestDaemon} */
  let primary;

  before(async () => {
    primary = await startTestDaemon({ modules: [createClusterModule()] });
    await createProject(primary.services, 'demo');
  });

  after(() => primary.stop());

  /**
   * @param {string} [scope] - Ties the token to a node before it joins
   * @returns {Promise<{ token: { id: string; token: string; role: TokenRole; label: string; expiresAt: number | null; }; client: RemoteQueueClient; }>} The satellite's token and client.
   */
  const satellite = async scope => {
    const token = await primary.services.tokens.create({
      label: 'satellite',
      role: 'node',
      scope,
    });
    const client = createRemoteQueueClient({
      primaryUrl: primary.url,
      token: token.token,
    });

    return { token, client };
  };

  /**
   * @param {string} nodeId - The node
   * @returns {Promise<Response>} The response to the removal.
   */
  const removeNode = nodeId =>
    primary.adminFetch(`/api/v1/nodes/${nodeId}`, { method: 'DELETE' });

  for (const [how, scope] of /** @type {const} */ ([
    ['its first join', undefined],
    ['its scope', 'node:n_gone'],
  ])) {
    it(`cannot come back with a token bound by ${how}`, async () => {
      const { client, token } = await satellite(scope);
      await join(client, 'n_gone');

      const removed = await removeNode('n_gone');
      assert.equal(removed.status, 204);

      await refusesToken(join(client, 'n_gone'));
      await refusesToken(client.nodeHeartbeat({}));
      await refusesToken(client.lease({ capacity: 1 }));
      await refusesToken(client.leasedBy());
      const nodes = await primary.services.nodes.list();
      assert.ok(!nodes.some(node => node.id === 'n_gone'));

      const [entry] = await primary.services.audit.list({
        action: 'node.remove',
      });
      assert.equal(entry?.target, 'n_gone');
      assert.deepEqual(entry?.data, { accessRevoked: 1 });
      const [ended] = await primary.services.audit.list({
        action: 'token.revoke',
      });
      assert.equal(ended?.target, token.id);

      const next = await satellite();
      const back = await join(next.client, 'n_gone');
      assert.equal(back.node.id, 'n_gone', 'a new token brings it back');
      await removeNode('n_gone');
    });
  }

  it('gets no job when it is removed while it asks for one', async () => {
    const { client } = await satellite();
    await join(client, 'n_asking');
    const queued = await primary.services.queue.enqueue(
      { project: 'demo', title: 'wanted', prompt: 'p' },
      { by: 'test' }
    );
    const { runners } = primary.services;
    const { slotsInUse } = runners;
    // Read after the token check and before the lease.
    runners.slotsInUse = async nodeId => {
      runners.slotsInUse = slotsInUse;
      const removed = await removeNode('n_asking');
      assert.equal(removed.status, 204);
      const slots = await slotsInUse(nodeId);
      return slots;
    };

    try {
      await assert.rejects(client.lease({ capacity: 1 }), {
        code: 'E_NOT_FOUND',
      });
      const job = await primary.services.jobs.get(queued.id);
      assert.deepEqual([job.state, job.leaseNode], ['queued', null]);
    } finally {
      runners.slotsInUse = slotsInUse;
      await primary.services.queue.cancel(queued.id, { by: 'test' });
    }
  });

  it('keeps its token when the removal is refused', async () => {
    const { client } = await satellite();
    await join(client, 'n_busy');
    const queued = await primary.services.queue.enqueue(
      { project: 'demo', title: 'held', prompt: 'p' },
      { by: 'test' }
    );
    const leased = await client.lease({ capacity: 1 });
    assert.equal(leased?.id, queued.id);

    const refused = await removeNode('n_busy');
    assert.equal(refused.status, 409);

    const beat = await client.heartbeat(queued.id, leased.leaseToken);
    assert.ok(beat.leaseExpiresAt > Date.now());
    const rejoined = await join(client, 'n_busy');
    assert.equal(rejoined.node.id, 'n_busy');
    await primary.services.queue.cancel(queued.id, { by: 'test' });
  });
});

it('keeps a removed node out after the primary restarts', async () => {
  await using home = await tempDaemonHome();
  /**
   * Starts the primary over the same store.
   *
   * @returns {Promise<Daemon>} The started daemon.
   */
  const boot = () =>
    startDaemon({
      env: {
        VESPIARY_HOME: home.path,
        VESPIARY_LISTEN_PORT: '0',
        VESPIARY_SOCKET: home.socket,
      },
      modules: [createClusterModule()],
      log: createLogger({ level: 'silent' }),
      handleSignals: false,
    });
  let daemon = await boot();

  try {
    const { token } = await daemon.ctx.services.tokens.create({
      label: 'satellite',
      role: 'node',
    });
    /**
     * The satellite as it starts, with the token in its config.
     *
     * @returns {Promise<{ node: NodeInfo; primary: PrimaryInfo; }>} The node and the primary as joined.
     */
    const start = () =>
      join(
        createRemoteQueueClient({ primaryUrl: daemon.url, token }),
        'n_restarted'
      );
    await start();
    await daemon.ctx.services.nodes.remove('n_restarted', { by: 'test' });
    await daemon.stop();
    daemon = await boot();

    await refusesToken(start());
  } finally {
    await daemon.stop();
  }
});
