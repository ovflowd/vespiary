import assert from 'node:assert/strict';
import { after, before, describe, it, mock } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { VERSION } from '#core/version.mjs';
import { freePort, requiresSshd, startSshMachine } from '#test/ssh-machine.mjs';
import { waitUntil } from '#test/wait.mjs';

import * as constants from '../constants.mjs';

/** @import { Executor } from '#executor/types.d.ts' */
/** @import { ExecutorHarness, TestDaemon } from '#test/types.d.ts' */
/** @import { Job } from '../../services/models.d.ts' */

// The real one may be in use on the machine that runs the tests.
const PORT = await freePort();
mock.module('../constants.mjs', {
  namedExports: { ...constants, FORWARD_PORT: PORT },
});

const { createGitModule } = await import('#git/index.mjs');
const { createMcpModule } = await import('#mcp/index.mjs');
const { createSecurityModule } = await import('#security/index.mjs');
const { signedInAccount } = await import('#test/conformance.mjs');
const { expectJson, startTestDaemon } = await import('#test/daemon.mjs');
const { createExecutorHarness, createSourceRepo, waitForState } =
  await import('#test/executor.mjs');
const { createForwardsModule } = await import('../forwards.mjs');
const { forwardViews } = await import('../forward-state.mjs');
const { createClusterModule } = await import('../index.mjs');
const { getRemoteQueue } = await import('../queue.mjs');
const { createSatelliteAgent } = await import('../satellite.mjs');

const FAKE_CLAUDE = fileURLToPath(import.meta.resolve('#test/fake-claude.mjs'));
const skip = await requiresSshd();

/** Use production heartbeat and shutdown timings. */
const TIMINGS = {
  heartbeatMs: 15_000,
  monitorMs: 1000,
  cancelGraceMs: 10_000,
};

const FREEZE_MS = 120_000;
/** Give the primary time to notice the dead line before advancing both clocks. */
const DETECT_MS = 20_000;

describe('a job on a node that cannot open its primary', { skip }, () => {
  const resources = new AsyncDisposableStack();
  /** @type {TestDaemon} */
  let primary;
  /** @type {Awaited<ReturnType<typeof startSshMachine>>} */
  let machine;
  /** @type {ExecutorHarness} */
  let node;
  /** @type {Executor} */
  let executor;

  before(async () => {
    primary = await startTestDaemon({
      modules: [
        createClusterModule(),
        createForwardsModule(),
        createGitModule(),
        createSecurityModule(),
        createMcpModule(),
      ],
    });
    resources.defer(() => primary.stop());
    machine = await startSshMachine();
    resources.use(machine);
    const response = await primary.adminFetch('/api/v1/nodes/join-tokens', {
      method: 'POST',
      body: { name: 'gpu-box', forward: machine.target },
    });
    const { forward, token, url } = await expectJson(response, 201);
    await machine.allow(forward.publicKey);

    node = await createExecutorHarness();
    resources.use(node);
    Object.assign(node.ctx.config.cluster, {
      mode: 'satellite',
      nodeName: 'gpu-box',
      primaryUrl: url,
      nodeToken: token.token,
    });
    await node.services.settings.update('swarm', {
      memory: { pressureAvg10: 100 },
    });
    await node.services.nodes.register({
      id: node.ctx.nodeId,
      name: 'gpu-box',
      role: 'satellite',
      version: VERSION,
    });
    await node.services.settings.update('providers', {
      claude: { command: FAKE_CLAUDE, env: {} },
    });
    const home = node.paths.home;
    await signedInAccount(
      /** @type {any} */ ({ home, services: node.services }),
      'personal'
    );
    const client = getRemoteQueue(node.ctx);
    assert.ok(client);
    const agent = createSatelliteAgent(node.ctx, { client });
    agent.start();
    resources.defer(() => agent.stop());
    try {
      await waitUntil(() => client.tunnel?.connected(), {
        what: 'the node to join',
        timeoutMs: 20_000,
      });
    } catch (cause) {
      // This was red once on GitHub, and nothing told which side was stuck.
      const lines = await forwardViews(primary);
      throw new Error(`The SSH connection: ${JSON.stringify([...lines])}`, {
        cause,
      });
    }
    executor = node.executor(TIMINGS);
    await executor.start();
    resources.defer(() => executor.stop());
    const source = await createSourceRepo();
    node.track(source);
    await primary.services.projects.create({
      name: 'demo',
      sourceKind: 'path',
      source,
    });
  });

  after(() => resources.disposeAsync());

  /**
   * @param {string} prompt - What the job is to do
   * @returns {Promise<Job>} The queued job.
   */
  const enqueue = prompt =>
    primary.services.queue.enqueue(
      {
        project: 'demo',
        title: 'asks',
        prompt,
        provider: 'claude',
        mode: 'ro',
        maxAttempts: 1,
      },
      { by: 'test' }
    );

  it('uses the MCP server of the primary', async () => {
    const job = await enqueue('Report this progress: halfway there');

    const done = await waitForState(
      primary.services,
      job.id,
      ['succeeded', 'failed', 'parked'],
      60_000
    );

    assert.equal(done.state, 'succeeded', done.error ?? '');
    const said = await primary.services.eventsLog.latest('job.progress', {
      subjectId: job.id,
    });
    assert.equal(said?.data.text, 'halfway there');
  });

  it('goes on while the line is frozen for two minutes', async t => {
    await node.services.settings.update('providers', {
      claude: { env: { FAKE_CLAUDE: 'hangs' } },
    });
    const job = await enqueue('Take your time.');
    const { leaseExpiresAt } = await waitForState(
      primary.services,
      job.id,
      ['running'],
      30_000
    );

    machine.freeze();
    const frozen = Date.now();
    try {
      await sleep(DETECT_MS);
      node.clock.advance(FREEZE_MS);
      const clock = primary.daemon.ctx.clock;
      const now = clock.now.bind(clock);
      t.mock.method(clock, 'now', () => now() + FREEZE_MS - DETECT_MS);
      await executor.check();
      await primary.services.queue.reclaimExpired();
      const { jobs } = await executor.status();
      assert.equal(jobs[0]?.stopping, null);
    } finally {
      machine.thaw();
    }

    await waitUntil(
      async () => {
        const now = await primary.services.jobs.get(job.id);
        const after_ = `${now.state} after ${Date.now() - frozen} ms`;
        assert.equal(now.state, 'running', `${after_}: ${now.error}`);

        return Number(now.leaseExpiresAt) > Number(leaseExpiresAt) + FREEZE_MS;
      },
      { what: 'its lease to be renewed', timeoutMs: 60_000 }
    );
    t.diagnostic(`renewed ${Date.now() - frozen} ms after the line froze`);
    await primary.services.queue.cancel(job.id, { by: 'test' });
    await waitForState(primary.services, job.id, ['cancelled'], 30_000);
    // An executor that stops leaves its agents running.
    await waitUntil(
      async () => {
        const { jobs } = await executor.status();

        return jobs.length === 0;
      },
      { what: 'the node to end the job', timeoutMs: 60_000 }
    );
  });
});
