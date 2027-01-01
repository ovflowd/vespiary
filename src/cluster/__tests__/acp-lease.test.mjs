import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { VERSION } from '#core/version.mjs';
import { setAcpEnabled } from '#providers/acp/switch.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { createProject } from '#test/services.mjs';

import { createClusterModule } from '../index.mjs';
import { createRemoteQueueClient } from '../remote-queue.mjs';

/** @import { TestContext } from 'node:test' */

/**
 * @param {TestContext} t - The test
 * @returns {Promise<{ primary: Awaited<ReturnType<typeof startTestDaemon>>,
 * client: ReturnType<typeof createRemoteQueueClient>, lease: (title: string)
 * => ReturnType<ReturnType<typeof createRemoteQueueClient>['lease']> }>} A
 * primary with a satellite that has joined it
 */
const joined = async t => {
  const primary = await startTestDaemon({ modules: [createClusterModule()] });
  t.after(() => primary.daemon.stop());
  const { queue, tokens } = primary.services;
  await createProject(primary.services, 'demo');
  const { token } = await tokens.create({ label: 'sat', role: 'node' });
  const client = createRemoteQueueClient({ primaryUrl: primary.url, token });
  await client.join({
    nodeId: 'n_switch',
    name: 'sat-acp',
    labels: [],
    capacity: 2,
    version: VERSION,
  });
  /** @param {string} title - A job to queue and lease
   * @returns {ReturnType<typeof client.lease>} The lease */
  const lease = async title => {
    await queue.enqueue(
      {
        project: 'demo',
        title,
        prompt: 'work',
        metadata: { acp: { version: '0.0.1' } },
      },
      { by: 'test' }
    );
    const leased = await client.lease({ capacity: 2 });
    return leased;
  };

  return { primary, client, lease };
};

describe('the ACP switch and a satellite', () => {
  it('goes with each job it leases, on and off', async t => {
    const { primary, lease } = await joined(t);

    const off = await lease('before');
    await setAcpEnabled(primary.services, true);
    const on = await lease('after');

    assert.equal(off?.title, 'before');
    assert.ok(off && !('acp' in off));
    assert.equal(on?.title, 'after');
    assert.ok(on && 'acp' in on && on.acp === true);
  });

  it('comes back as what the job keeps, on a run that fails too', async t => {
    const { primary, client, lease } = await joined(t);
    const { jobs } = primary.services;
    const leased = await lease('work');
    assert.ok(leased);
    const { id, leaseToken } = leased;
    const queued = await jobs.get(id);
    assert.ok(!('acp' in queued.metadata), 'nobody enqueues the record');

    await client.markRunning(id, leaseToken, { acp: { version: '0.120.1' } });
    const running = await jobs.get(id);
    assert.deepEqual(running.metadata.acp, { version: '0.120.1' });

    await client.fail(id, leaseToken, {
      error: 'broke',
      retryable: false,
      acp: { version: '0.120.1', fallback: 'the adapter stopped' },
    });
    const failed = await jobs.get(id);
    assert.equal(failed.state, 'failed');
    assert.deepEqual(failed.metadata.acp, {
      version: '0.120.1',
      fallback: 'the adapter stopped',
    });
  });

  it('keeps the version a later attempt on the CLI does not name', async t => {
    const { primary, client, lease } = await joined(t);
    const leased = await lease('work');
    assert.ok(leased);
    const { id, leaseToken } = leased;

    await client.markRunning(id, leaseToken, { acp: { version: '0.120.1' } });
    await client.markRunning(id, leaseToken, {
      acp: { fallback: 'this node has no pinned adapter' },
    });

    const job = await primary.services.jobs.get(id);
    assert.deepEqual(job.metadata.acp, {
      version: '0.120.1',
      fallback: 'this node has no pinned adapter',
    });
  });
});
