/** @import { Daemon } from '../../types.d.ts' */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';

import { createLogger } from '#core/logger.mjs';
import { VERSION } from '#core/version.mjs';
import { getProvider } from '#providers/registry.mjs';
import { pendingReviews } from '#services/terms.mjs';
import { startDaemon } from '#src/daemon.mjs';
import { tempDaemonHome } from '#test/daemon-home.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { createProject, createTestServices } from '#test/services.mjs';
import { waitUntil } from '#test/wait.mjs';
import { TERMS } from '#web/lib/terms.mjs';

import {
  FAILURE_KIND_FEATURE,
  MEMORY_POOL_FEATURE,
  NODE_NAME_FEATURE,
  USAGE_SETTLEMENT_FEATURE,
} from '../constants.mjs';
import { createClusterModule } from '../index.mjs';
import { prepareJoin } from '../join.mjs';
import { createPrimaryClient } from '../primary.mjs';
import { getQueue, getRemoteQueue } from '../queue.mjs';
import { createRemoteQueueClient } from '../remote-queue.mjs';
import { createNodeToken } from './node-token.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */
/** @import { JoinInfo } from '../types.d.ts' */

/**
 * @param {Promise<unknown>} promise
 * @param {string} code
 */
async function rejectsWith(promise, code) {
  await assert.rejects(promise, error => {
    assert.equal(/** @type {any} */ (error).code, code);
    return true;
  });
}

describe('satellite cluster API', () => {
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
   * @param {string} label - Token label
   * @returns {Promise<string>}
   */
  const nodeToken = async label => {
    const created = await createNodeToken(primary, label);
    return created.token;
  };

  it('leases, runs and completes a job end to end with fencing and usage', async () => {
    const token = await nodeToken('sat-a');
    const client = createRemoteQueueClient({ primaryUrl: primary.url, token });
    const queued = await primary.services.queue.enqueue(
      { project: 'demo', title: 'build it', prompt: 'do the thing' },
      { by: 'test' }
    );

    await rejectsWith(client.lease({ capacity: 1 }), 'E_FORBIDDEN');

    const joined = await client.join({
      nodeId: 'n_sata',
      name: 'sat-a',
      labels: [],
      capacity: 2,
      version: VERSION,
    });
    assert.equal(joined.node.role, 'satellite');
    assert.equal(joined.primary.boundNode, 'n_sata');
    const info = await client.info();
    assert.equal(info.boundNode, 'n_sata');
    await rejectsWith(
      client.join({
        nodeId: 'n_other',
        name: 'sat-x',
        labels: [],
        capacity: 1,
        version: VERSION,
      }),
      'E_CONFLICT'
    );

    const offer = {
      capacity: 2,
      cpu: { free: 0, defaultCores: 1, ceiling: 2 },
    };
    let waits = false;
    const blocked = await client.lease({
      ...offer,
      /** Notes the reason. */
      cpuBlocked: () => {
        waits = true;
      },
    });
    assert.equal(blocked, null);
    assert.ok(waits);
    const leased = await client.lease({ nodeId: 'n_spoofed', capacity: 2 });
    assert.ok(leased);
    assert.equal(leased.id, queued.id);
    assert.equal(
      leased.leaseNode,
      'n_sata',
      "the primary uses the token's node, not the claimed one"
    );
    assert.equal(leased.project.name, 'demo');
    assert.equal(leased.agent.mcpUrl, `${primary.url}/mcp`);
    assert.equal(leased.agent.suggestionScope, 'project');
    const agent = await primary.services.tokens.verify(leased.agent.token);
    assert.deepEqual(
      { role: agent?.role, scope: agent?.scope },
      { role: 'agent', scope: `job:${queued.id}` }
    );

    await rejectsWith(
      client.heartbeat(queued.id, 'not-the-token'),
      'E_CONFLICT'
    );
    const beat = await client.heartbeat(queued.id, leased.leaseToken);
    assert.ok(beat.leaseExpiresAt > Date.now());
    const running = await client.markRunning(queued.id, leased.leaseToken, {
      usedAccountId: 'ac_satellite_only',
      usedAccountLabel: 'Personal',
      pid: 4242,
      limits: {
        state: 'enforced',
        memoryMax: 123,
        tasksMax: 55,
        cpuQuota: '75%',
        detached: false,
      },
      branch: 'vespiary/x',
    });
    assert.equal(running.state, 'running');
    assert.equal(running.metadata.usedAccountLabel, 'Personal');
    const start = await primary.services.eventsLog.latest('job.started', {
      subjectId: queued.id,
    });
    assert.deepEqual(start?.data.limits, {
      state: 'enforced',
      memoryMax: 123,
      tasksMax: 55,
      cpuQuota: '75%',
      detached: false,
    });
    const mine = await client.leasedBy();
    assert.deepEqual(
      mine.map(job => job.id),
      [queued.id]
    );

    const usageId = await client.usage.record({
      provider: 'codex',
      role: 'swarm',
      jobId: queued.id,
      inputTokens: 7,
    });
    assert.ok(usageId);
    const sampleId = await client.samples.record({
      subjectKind: 'job',
      subjectId: queued.id,
      cpuPct: 12,
      data: { memoryMax: 'max' },
    });
    assert.ok(sampleId);

    const done = await client.complete(queued.id, leased.leaseToken, {
      exitCode: 0,
      resultSummary: 'all good',
      resultText: '# Report\n\nall good',
    });
    assert.equal(done.state, 'succeeded');
    await rejectsWith(
      client.samples.record({
        subjectKind: 'job',
        subjectId: queued.id,
        data: { tasks: 88 },
      }),
      'E_CONFLICT'
    );
    const response = await primary.adminFetch(`/api/v1/jobs/${queued.id}`);
    const detail = await response.json();
    assert.equal(detail.resources.memoryMax, null);
    assert.equal(detail.resources.tasksMax, 55);
    assert.equal(detail.resources.cpuQuota, '75%');
    assert.equal(detail.resources.cpu, null);
    assert.equal(detail.resources.limitState, 'enforced');
    assert.equal(done.resultSummary, 'all good');
    assert.equal(detail.metadata.usedAccountLabel, 'Personal');
    const result = await primary.services.jobs.readResult(queued.id);
    assert.equal(
      result,
      '# Report\n\nall good',
      'the primary serves the result the satellite ran'
    );
    const revoked = await primary.services.tokens.verify(leased.agent.token);
    assert.equal(revoked, null, "the job's agent token dies with the job");
    await rejectsWith(
      client.complete(queued.id, leased.leaseToken, {}),
      'E_CONFLICT'
    );

    const usage = await primary.services.usage.summary({ by: 'node' });
    assert.deepEqual(
      usage.map(row => [row.key, row.inputTokens]),
      [['n_sata', 7]]
    );
    const samples = await primary.services.samples.list({
      subjectKind: 'job',
      subjectId: queued.id,
    });
    assert.equal(samples[0]?.nodeId, 'n_sata');
    assert.equal(samples[0]?.data.memoryMax, null);
  });

  it('refuses lease operations on jobs another node holds and requeues failures', async () => {
    const tokenA = await nodeToken('sat-b');
    const tokenB = await nodeToken('sat-c');
    const a = createRemoteQueueClient({
      primaryUrl: primary.url,
      token: tokenA,
    });
    const b = createRemoteQueueClient({
      primaryUrl: primary.url,
      token: tokenB,
    });
    await a.join({ nodeId: 'n_satb', name: 'sat-b', version: VERSION });
    await b.join({ nodeId: 'n_satc', name: 'sat-c', version: VERSION });
    const queued = await primary.services.queue.enqueue(
      { project: 'demo', title: 'flaky', prompt: 'p' },
      { by: 'test' }
    );
    const leased = await a.lease({});
    assert.equal(leased?.id, queued.id);
    await rejectsWith(
      b.samples.record({
        subjectKind: 'job',
        subjectId: queued.id,
        data: { memoryMax: 1 },
      }),
      'E_CONFLICT'
    );
    const nothing = await b.lease({});
    assert.equal(nothing, null);
    await rejectsWith(
      b.fail(queued.id, leased.leaseToken, { error: 'hijack' }),
      'E_CONFLICT'
    );

    const failed = await a.fail(queued.id, leased.leaseToken, {
      error: 'exit 1',
      retryable: true,
    });
    assert.equal(failed.state, 'queued');
    assert.equal(failed.attempts, 1);
    // This daemon is shared by the suite. A real retry could become eligible
    // while a later test is waiting for its own satellite.
    await primary.services.queue.cancel(queued.id, { by: 'test' });
  });

  it('keeps the checks of jobs out of the project that an older satellite refuses', async () => {
    const token = await nodeToken('sat-strict');
    const client = createRemoteQueueClient({ primaryUrl: primary.url, token });
    await client.join({
      nodeId: 'n_strict',
      name: 'sat-strict',
      version: VERSION,
    });
    const checks = [['npm', 'test']];
    const jobChecks = [['npm', 'run', 'test:changed']];
    const { projects, queue } = primary.services;
    await projects.update('demo', {
      providerOverrides: {
        mergeQueue: { checks, jobChecks },
        land: { checks, jobChecks },
        claude: 'opus',
      },
    });
    const queued = await queue.enqueue(
      { project: 'demo', title: 'work', prompt: 'p' },
      { by: 'test' }
    );
    const leased = await client.lease({});
    assert.equal(leased?.id, queued.id);
    assert.deepEqual(leased.project.providerOverrides, {
      mergeQueue: { checks },
      land: { checks },
      claude: 'opus',
    });
    await queue.cancel(queued.id, { by: 'test' });
    await projects.update('demo', { providerOverrides: {} });
  });

  it('sends the checks of the instance with a job, whatever jobs run themselves', async () => {
    const token = await nodeToken('sat-checks');
    const client = createRemoteQueueClient({ primaryUrl: primary.url, token });
    await client.join({
      nodeId: 'n_checks',
      name: 'sat-checks',
      version: VERSION,
    });
    const checks = [['npm', 'test']];
    const { queue, settings } = primary.services;
    // A satellite reads the settings of its own instance, not these.
    for (const jobChecks of [[], [['npm', 'run', 'test:changed']]]) {
      await settings.update('mergeQueue', { checks, jobChecks });
      const queued = await queue.enqueue(
        { project: 'demo', title: 'work', prompt: 'p' },
        { by: 'test' }
      );
      const leased = await client.lease({});
      assert.equal(leased?.id, queued.id);
      assert.deepEqual(leased.project.providerOverrides, {
        mergeQueue: { checks },
      });
      await queue.cancel(queued.id, { by: 'test' });
    }
    await settings.update('mergeQueue', { checks: [], jobChecks: [] });
  });

  it('takes back a job an older satellite returns whenever its target moved', async () => {
    const token = await nodeToken('sat-older');
    const client = createRemoteQueueClient({ primaryUrl: primary.url, token });
    await client.join({
      nodeId: 'n_older',
      name: 'sat-older',
      version: VERSION,
    });
    const queued = await primary.services.queue.enqueue(
      { project: 'demo', title: 'long', prompt: 'p', maxAttempts: 1 },
      { by: 'test' }
    );
    const leased = await client.lease({});
    assert.equal(leased?.id, queued.id);
    const returned = await client.fail(queued.id, leased.leaseToken, {
      error: `blocked: stale base (${'a'.repeat(40)}). Recheck work on the updated base.`,
      baseMoved: true,
      retryable: true,
      exitCode: 0,
    });
    assert.equal(returned.state, 'queued');
    assert.equal(returned.attempts, 0);
    assert.equal(returned.nodeAffinity, 'n_older');
    assert.equal(returned.metadata.baseRequeues, 1);
    const again = await client.lease({});
    assert.equal(again?.metadata.baseRequeues, 1);
    await primary.services.queue.cancel(queued.id, { by: 'test' });
  });

  it('keeps a node id with the token that holds it until that token is revoked or expires', async () => {
    const first = await primary.services.tokens.create({
      label: 'sat-own',
      role: 'node',
    });
    const owner = createRemoteQueueClient({
      primaryUrl: primary.url,
      token: first.token,
    });
    await owner.join({ nodeId: 'n_satown', name: 'sat-own', version: VERSION });

    const thiefToken = await nodeToken('sat-thief');
    const second = createRemoteQueueClient({
      primaryUrl: primary.url,
      token: thiefToken,
    });
    await rejectsWith(
      second.join({ nodeId: 'n_satown', name: 'thief', version: VERSION }),
      'E_CONFLICT'
    );
    const scoped = await primary.services.tokens.create({
      label: 'sat-scoped',
      role: 'node',
      scope: 'node:n_satscp',
    });
    const otherThiefToken = await nodeToken('sat-thief2');
    const third = createRemoteQueueClient({
      primaryUrl: primary.url,
      token: otherThiefToken,
    });
    await rejectsWith(
      third.join({ nodeId: 'n_satscp', name: 'thief', version: VERSION }),
      'E_CONFLICT'
    );
    const viaScope = createRemoteQueueClient({
      primaryUrl: primary.url,
      token: scoped.token,
    });
    const joined = await viaScope.join({
      nodeId: 'n_satscp',
      name: 'sat-scoped',
      version: VERSION,
    });
    assert.equal(joined.node.id, 'n_satscp');

    await primary.services.tokens.revoke(first.id);
    const rotated = await second.join({
      nodeId: 'n_satown',
      name: 'sat-own',
      version: VERSION,
    });
    assert.equal(
      rotated.primary.boundNode,
      'n_satown',
      'a revoked token gives its node id up'
    );
  });

  it('keeps the platform a node token first joined with, until nodes rm ends the token', async () => {
    const created = await primary.services.tokens.create({
      label: 'sat-mac',
      role: 'node',
    });
    const client = createRemoteQueueClient({
      primaryUrl: primary.url,
      token: created.token,
    });
    /** @type {JoinInfo} */
    const mac = {
      nodeId: 'n_satmac',
      name: 'sat-mac',
      version: VERSION,
      capabilities: ['agents'],
    };
    await client.join({ ...mac, platform: 'darwin' });
    const queued = await primary.services.queue.enqueue(
      {
        project: 'demo',
        title: 'claude only',
        prompt: 'p',
        provider: 'claude',
      },
      { by: 'test' }
    );
    const first = await client.lease({ capacity: 1 });
    assert.equal(first, null, 'a Mac gets no claude job');

    await rejectsWith(client.join({ ...mac, platform: 'linux' }), 'E_CONFLICT');
    const node = await primary.services.nodes.get('n_satmac');
    assert.equal(node.platform, 'darwin');
    const [refused] = await primary.services.audit.list({
      action: 'cluster.join.refused',
    });
    assert.deepEqual(
      { target: refused?.target, data: refused?.data },
      {
        target: 'n_satmac',
        data: {
          platform: 'linux',
          reason:
            'node n_satmac joined as darwin, not linux: to move it to another platform, remove it (vespiary nodes rm n_satmac) and join with a new token',
        },
      }
    );

    const silent = await client.join(mac);
    assert.equal(
      silent.node.platform,
      'darwin',
      "a join that reports none gets the token's"
    );
    const again = await client.lease({ capacity: 1 });
    assert.equal(again, null, 'the Mac still gets no claude job');

    // Moving the node: remove it, join with a new token. Until the node is
    // removed, a new token takes its platform.
    await primary.services.tokens.revoke(created.id);
    const movedToken = await nodeToken('sat-moved');
    const moved = createRemoteQueueClient({
      primaryUrl: primary.url,
      token: movedToken,
    });
    await rejectsWith(moved.join({ ...mac, platform: 'linux' }), 'E_CONFLICT');
    await primary.services.nodes.remove('n_satmac', { by: 'admin' });
    const linux = await moved.join({ ...mac, platform: 'linux' });
    assert.equal(linux.node.platform, 'linux');
    await primary.services.queue.cancel(queued.id, { by: 'test' });
    await primary.services.nodes.remove('n_satmac', { by: 'admin' });
    // A job on the Mac may have read the old token.
    await rejectsWith(
      client.join({ ...mac, platform: 'linux' }),
      'E_UNAUTHENTICATED'
    );
  });

  it('answers a retried lease request with the lease the first one took', async () => {
    const token = await nodeToken('sat-retry');
    const client = createRemoteQueueClient({ primaryUrl: primary.url, token });
    await client.join({
      nodeId: 'n_satretry',
      name: 'sat-retry',
      version: VERSION,
    });
    const queued = await primary.services.queue.enqueue(
      { project: 'demo', title: 'once', prompt: 'p' },
      { by: 'test' }
    );
    const other = await primary.services.queue.enqueue(
      { project: 'demo', title: 'twice', prompt: 'p' },
      { by: 'test' }
    );
    /**
     * @param {string} requestId
     * @returns {Promise<any>}
     */
    const lease = async requestId => {
      const response = await primary.httpFetch('/api/v1/cluster/lease', {
        method: 'POST',
        token,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ requestId, capacity: 5 }),
      });
      assert.equal(response.status, 200);
      /** @type {any} */
      const body = await response.json();
      return body;
    };
    const lost = await lease('req-00000001');
    assert.equal(lost.job.id, queued.id);
    const retried = await lease('req-00000001');
    assert.equal(
      retried.job.id,
      queued.id,
      'the retry does not lease a second job'
    );
    assert.equal(retried.job.leaseToken, lost.job.leaseToken);
    const oldAgent = await primary.services.tokens.verify(lost.agent.token);
    assert.equal(
      oldAgent,
      null,
      'the agent token of the lost response is revoked'
    );
    const newAgent = await primary.services.tokens.verify(retried.agent.token);
    assert.equal(newAgent?.scope, `job:${queued.id}`);
    const next = await lease('req-00000002');
    assert.equal(next.job.id, other.id);
    for (const leased of [retried.job, next.job]) {
      await client.fail(leased.id, leased.leaseToken, {
        error: 'test over',
        retryable: false,
      });
    }
  });

  for (const transport of /** @type {const} */ (['https', 'tunnel'])) {
    it(`gives a leased job the address the node joined through, over ${transport}`, async () => {
      await using leader = await startTestDaemon({
        modules: [createClusterModule()],
      });
      await createProject(leader.services, 'demo');
      await leader.services.settings.update('instance', {
        publicUrl: 'https://unreachable.example.com',
      });
      const created = await leader.services.tokens.create({
        label: 'behind-nat',
        role: 'node',
      });
      await using satellite = await startTestDaemon({
        env: {
          VESPIARY_CLUSTER_MODE: 'satellite',
          VESPIARY_PRIMARY_URL: leader.url,
          VESPIARY_NODE_TOKEN: created.token,
          VESPIARY_NODE_TRANSPORT: transport,
        },
        modules: [
          createClusterModule({
            satellite: { intervalMs: 50, retryMinMs: 50 },
          }),
        ],
      });
      const { nodeId } = satellite.daemon.ctx;
      const queue = getRemoteQueue(satellite.daemon.ctx);
      assert.ok(queue);
      await waitUntil(async () => {
        const nodes = await leader.services.nodes.list();
        return (
          nodes.some(node => node.id === nodeId) &&
          (transport === 'https' || queue.tunnel?.connected())
        );
      });
      assert.equal(queue.tunnel === null, transport === 'https');

      const job = await leader.services.queue.enqueue(
        { project: 'demo', title: 'behind NAT', prompt: 'p' },
        { by: 'test' }
      );
      const leased = await queue.lease({ nodeId, capacity: 1 });
      assert.equal(leased?.id, job.id);
      assert.equal(leased.agent.mcpUrl, `${leader.url}/mcp`);
      const agent = await leader.services.tokens.verify(leased.agent.token);
      assert.equal(agent?.scope, `job:${job.id}`);
    });
  }

  it('keeps the prefix of the join address and the rest of the agent access', async () => {
    const agent = {
      token: 'agent-token',
      mcpUrl: 'https://unreachable.example.com/mcp',
      expiresAt: 1234,
      context: 'memories',
    };
    const answers = [
      { job: { id: 'j_1' }, project: { name: 'demo' }, agent },
      { job: { id: 'j_2' }, project: { name: 'demo' } },
    ];
    const client = createRemoteQueueClient({
      primaryUrl: 'https://primary.example.com/base/',
      token: 'node-token',
      fetch: async () => Response.json(answers.shift()),
    });

    const leased = await client.lease({ capacity: 1 });
    assert.deepEqual(leased?.agent, {
      ...agent,
      mcpUrl: 'https://primary.example.com/base/mcp',
    });

    const bare = await client.lease({ capacity: 1 });
    assert.equal(bare?.id, 'j_2');
    assert.equal(bare.agent, undefined, 'an answer without agent access');
  });

  it('counts the GitHub runners the primary drives on a satellite against its leases', async () => {
    const token = await nodeToken('sat-ci');
    const client = createRemoteQueueClient({ primaryUrl: primary.url, token });
    await client.join({
      nodeId: 'n_satci',
      name: 'sat-ci',
      capacity: 1,
      version: VERSION,
    });
    const pool = await primary.services.runners.addPool({
      node: 'n_satci',
      kind: 'github',
      name: 'ci-sat',
      instances: 1,
      options: { scope: 'repo:acme/api' },
    });
    /**
     * @param {string} activeState
     * @returns {Promise<void>}
     */
    const runner = activeState =>
      primary.services.runners.recordStatus(pool, { state: 'running' }, [
        { n: 1, status: { state: 'idle', activeState } },
      ]);
    await primary.services.queue.enqueue(
      { project: 'demo', title: 'after the runner', prompt: 'p' },
      { by: 'test' }
    );

    await runner('active');
    const full = await client.lease({ capacity: 1 });
    assert.equal(full, null, 'the idle runner holds its only place');

    await runner('inactive');
    const leased = await client.lease({ capacity: 1 });
    assert.ok(leased);
    await client.fail(leased.id, leased.leaseToken, {
      error: 'test over',
      retryable: false,
    });
  });

  it('serves satellites only to node tokens and exposes a read-only cluster view', async () => {
    const lease = await primary.adminFetch('/api/v1/cluster/lease', {
      method: 'POST',
      body: {},
    });
    assert.equal(lease.status, 403);
    const observer = await primary.services.tokens.create({
      label: 'watch',
      role: 'observer',
    });
    const denied = await primary.httpFetch('/api/v1/cluster/lease', {
      method: 'POST',
      token: observer.token,
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(denied.status, 403);
    const view = await primary.httpFetch('/api/v1/cluster/status', {
      token: observer.token,
    });
    assert.equal(view.status, 200);
    /** @type {any} */
    const body = await view.json();
    assert.equal(body.leader.nodeId, primary.daemon.ctx.nodeId);
    const self = body.nodes.find(
      (/** @type {any} */ node) => node.id === primary.daemon.ctx.nodeId
    );
    assert.equal(self.leader, true);
    assert.equal(self.health, 'online');
    const anonymous = await primary.httpFetch('/api/v1/cluster/info');
    assert.equal(anonymous.status, 401);
  });

  it("prepares `init --join`: checks the token's role and returns the satellite config block", async () => {
    const token = await nodeToken('sat-join');
    const plan = await prepareJoin({
      url: `${primary.url}/`,
      token,
      nodeName: 'helper',
      labels: ['gpu'],
      capacity: 2,
    });
    assert.deepEqual(plan.cluster, {
      mode: 'satellite',
      primaryUrl: primary.url,
      nodeToken: token,
      nodeName: 'helper',
      labels: ['gpu'],
      capacity: 2,
    });
    assert.equal(plan.primary.role, 'node');
    assert.deepEqual(plan.warnings, [
      'the node token travels over plain http; prefer https',
    ]);

    const observer = await primary.services.tokens.create({
      label: 'not-a-node',
      role: 'observer',
    });
    await rejectsWith(
      prepareJoin({ url: primary.url, token: observer.token }),
      'E_INVALID'
    );
    await rejectsWith(
      prepareJoin({
        url: primary.url,
        token: `vsp_t_0000000000aaaaaaaaaaaa_${'x'.repeat(43)}`,
      }),
      'E_UNAUTHENTICATED'
    );
    await rejectsWith(
      prepareJoin({ url: 'http://192.0.2.10:7700', token }),
      'E_INVALID'
    );
    await rejectsWith(
      prepareJoin({ url: 'ftp://primary', token }),
      'E_INVALID'
    );
    await rejectsWith(
      prepareJoin({ url: 'http://127.0.0.1:1', token }),
      'E_UNAVAILABLE'
    );

    const client = createRemoteQueueClient({ primaryUrl: primary.url, token });
    await client.join({
      nodeId: 'n_satjoin',
      name: 'helper',
      version: VERSION,
    });
    const again = await prepareJoin({ url: primary.url, token });
    assert.match(again.warnings.join('\n'), /already joined as node n_satjoin/);
  });

  it('records the capabilities a node joins with, as init --join --capabilities sets them', async () => {
    const token = await nodeToken('sat-capabilities');
    const client = createRemoteQueueClient({ primaryUrl: primary.url, token });

    const joined = await client.join({
      nodeId: 'n_satfiles',
      name: 'files-only',
      version: VERSION,
      platform: 'linux',
      capabilities: ['runners', 'files'],
    });

    assert.equal(joined.primary.boundNode, 'n_satfiles');
    const node = await primary.services.nodes.get('n_satfiles');
    assert.deepEqual(node.capabilities, ['runners', 'files']);
  });

  it('mirrors the primary’s choice when two hostnames give the same default', async () => {
    await using leader = await startTestDaemon({
      hostname: () => 'Studio.lan',
      modules: [createClusterModule()],
    });
    const code = await leader.services.tokens.create({
      role: 'node',
      label: 'other-studio',
    });
    await using satellite = await startTestDaemon({
      hostname: () => 'Studio.local',
      env: {
        VESPIARY_CLUSTER_MODE: 'satellite',
        VESPIARY_PRIMARY_URL: leader.url,
        VESPIARY_NODE_TOKEN: code.token,
      },
      modules: [createClusterModule()],
    });
    const { ctx } = satellite.daemon;
    await waitUntil(() => ctx.config.cluster.nodeName === 'Studio-2');
    const remote = await leader.services.nodes.get(ctx.nodeId);
    const local = await satellite.services.nodes.get(ctx.nodeId);
    assert.equal(remote.name, 'Studio-2');
    assert.equal(local.name, remote.name);
  });

  it('gives a configured name that is taken a number, tells the satellite and keeps it', async () => {
    const token = await nodeToken('sat-twin');
    const env = {
      VESPIARY_CLUSTER_MODE: 'satellite',
      VESPIARY_PRIMARY_URL: primary.url,
      VESPIARY_NODE_NAME: 'twin',
    };
    await using first = await startTestDaemon({
      env: { ...env, VESPIARY_NODE_TOKEN: token },
      modules: [createClusterModule()],
    });
    const holds = async (/** @type {TestDaemon} */ d) => {
      const nodes = await primary.services.nodes.list();

      return nodes.find(node => node.id === d.daemon.ctx.nodeId)?.name;
    };
    await waitUntil(async () => {
      const name = await holds(first);
      return name === 'twin';
    });
    const otherToken = await nodeToken('sat-twin-2');
    await using second = await startTestDaemon({
      env: { ...env, VESPIARY_NODE_TOKEN: otherToken },
      modules: [createClusterModule()],
    });
    const { ctx } = second.daemon;
    await waitUntil(() => ctx.config.cluster.nodeName === 'twin-2');
    const name = await holds(second);
    assert.equal(name, 'twin-2');
    const local = await second.services.nodes.get(ctx.nodeId);
    assert.equal(local.name, 'twin-2');
  });

  it('runs a satellite daemon that joins, heartbeats, mirrors draining and leases through the primary', async () => {
    const token = await nodeToken('sat-daemon');
    await using satellite = await startTestDaemon({
      env: {
        VESPIARY_CLUSTER_MODE: 'satellite',
        VESPIARY_PRIMARY_URL: primary.url,
        VESPIARY_NODE_TOKEN: token,
        VESPIARY_NODE_NAME: 'helper-1',
        VESPIARY_NODE_LABELS: 'arm64',
      },
      modules: [
        createClusterModule({ satellite: { intervalMs: 50, retryMinMs: 50 } }),
      ],
    });
    const nodeId = satellite.daemon.ctx.nodeId;
    assert.equal(
      satellite.daemon.ctx.isLeader(),
      false,
      'a satellite never leads'
    );
    await waitUntil(async () => {
      const nodes = await primary.services.nodes.list();
      return nodes.some(node => node.id === nodeId);
    });
    const registered = await primary.services.nodes.get(nodeId);
    assert.deepEqual(
      {
        role: registered.role,
        name: registered.name,
        labels: registered.labels,
      },
      { role: 'satellite', name: 'helper-1', labels: ['arm64'] }
    );

    await waitUntil(async () => {
      const node = await primary.services.nodes.get(nodeId);
      return node.stats.agentUser === false;
    });

    await primary.services.nodes.setDraining(nodeId, true, { by: 'test' });
    await waitUntil(async () => {
      const local = await satellite.services.nodes.get(nodeId);
      return local.draining;
    });

    const queue = getQueue(satellite.daemon.ctx);
    assert.equal(queue, getRemoteQueue(satellite.daemon.ctx));
    await primary.services.queue.enqueue(
      { project: 'demo', title: 'arm job', prompt: 'p', labels: ['arm64'] },
      { by: 'test' }
    );
    const blocked = await queue.lease({ nodeId, capacity: 1 });
    assert.equal(blocked, null, 'a drained node gets nothing');
    await primary.services.nodes.setDraining(nodeId, false, { by: 'test' });

    assert.equal(registered.platform, process.platform);
    await primary.services.nodes.setCapabilities(
      nodeId,
      { disable: ['agents'] },
      { by: 'test' }
    );
    await waitUntil(async () => {
      const local = await satellite.services.nodes.get(nodeId);
      return !local.capabilities.includes('agents');
    });
    const agentless = await queue.lease({ nodeId, capacity: 1 });
    assert.equal(agentless, null, 'a node without agents gets nothing');
    await primary.services.nodes.setCapabilities(
      nodeId,
      { enable: ['agents'] },
      { by: 'test' }
    );

    const leased = await queue.lease({ nodeId, capacity: 1 });
    assert.equal(leased?.title, 'arm job');
    assert.equal(leased?.leaseNode, nodeId);

    const local = getQueue(primary.daemon.ctx);
    assert.equal(local, primary.services.queue);
  });

  it('leases no job with Git hooks to a satellite without an agent user', async () => {
    const token = await nodeToken('sat-hooks');
    const client = createRemoteQueueClient({ primaryUrl: primary.url, token });
    await client.join({
      nodeId: 'n_hooks',
      name: 'sat-hooks',
      labels: ['hooks'],
      capacity: 1,
      version: VERSION,
    });
    await primary.services.projects.create({
      name: 'hooked',
      sourceKind: 'git',
      source: 'https://example.com/hooked.git',
      providerOverrides: {
        gitPolicy: { prePush: [{ command: ['npm', 'run', 'lint'] }] },
      },
    });
    const job = await primary.services.queue.enqueue(
      { project: 'hooked', title: 'push', prompt: 'p', labels: ['hooks'] },
      { by: 'test' }
    );
    const request = { capacity: 1, projects: [job.projectId] };

    await client.nodeHeartbeat({ stats: { agentUser: false } });
    const refused = await client.lease(request);
    assert.equal(refused, null);

    await client.nodeHeartbeat({ stats: { agentUser: true } });
    const leased = await client.lease(request);
    assert.equal(leased?.id, job.id);
  });

  it('leases no writing job that needs {agent} to a satellite on an older release', async () => {
    const token = await nodeToken('sat-agent');
    const client = createRemoteQueueClient({ primaryUrl: primary.url, token });
    const older = createPrimaryClient({ primaryUrl: primary.url, token });
    await client.join({
      nodeId: 'n_agent',
      name: 'sat-agent',
      labels: ['agent'],
      capacity: 1,
      version: VERSION,
    });
    await primary.services.projects.create({
      name: 'assisted',
      sourceKind: 'git',
      source: 'https://example.com/assisted.git',
      providerOverrides: { commitTrailers: { 'Assisted-by': '{agent}' } },
    });
    const job = await primary.services.queue.enqueue(
      { project: 'assisted', title: 'commit', prompt: 'p', labels: ['agent'] },
      { by: 'test' }
    );
    const request = { capacity: 1, projects: [job.projectId] };

    // What a satellite of an earlier release asks with.
    const refused = await older.request('POST', '/cluster/lease', request);
    assert.equal(refused.job, null);
    const node = await primary.services.nodes.get('n_agent');
    const hold = await primary.services.queue.jobHold(job.id, [node]);
    assert.match(String(hold), /cannot fill in the \{agent\} commit trailer/);

    const leased = await client.lease(request);
    assert.equal(leased?.id, job.id);
  });

  it('shows the pool reading of a satellite whose clock is off', async () => {
    const token = await nodeToken('sat-clock');
    const client = createRemoteQueueClient({ primaryUrl: primary.url, token });
    await client.join({
      nodeId: 'n_clock',
      name: 'sat-clock',
      labels: [],
      capacity: 1,
      version: VERSION,
    });
    const at = Date.now() - 90_000;
    const pool = {
      at,
      max: 100,
      used: 40,
      reserved: 0,
      hostFree: 60,
      reserve: 20,
      enforcedMax: null,
      pressure: false,
      reason: null,
    };
    await client.nodeHeartbeat({ stats: { at, pool } });
    const response = await primary.adminFetch('/api/v1/cluster/status');
    /** @type {any} */
    const body = await response.json();
    const node = body.nodes.find(
      (/** @type {any} */ item) => item.id === 'n_clock'
    );
    assert.equal(node.pool?.used, 40);
  });

  it("shows each node's job limit and where it comes from, a satellite's as it reports it", async () => {
    /**
     * A node of the primary's cluster view.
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
    const satellite = async (/** @type {Record<string, string>} */ env) => {
      const token = await nodeToken(`sat-${env.VESPIARY_NODE_NAME}`);
      return startTestDaemon({
        env: {
          VESPIARY_CLUSTER_MODE: 'satellite',
          VESPIARY_PRIMARY_URL: primary.url,
          VESPIARY_NODE_TOKEN: token,
          ...env,
        },
        modules: [
          createClusterModule({
            satellite: { intervalMs: 50, retryMinMs: 50 },
          }),
        ],
      });
    };

    // `init --join --capacity 2`: its own settings say 3, which do not apply.
    await using joined = await satellite({
      VESPIARY_NODE_NAME: 'capped',
      VESPIARY_NODE_CAPACITY: '2',
    });
    // Without --capacity, its own swarm.maxConcurrentJobs applies, which the
    // primary has no other way to know.
    await using own = await satellite({ VESPIARY_NODE_NAME: 'own' });
    await own.services.settings.update('swarm', { maxConcurrentJobs: 4 });

    await waitUntil(async () => {
      const capped = await viewed(joined.daemon.ctx.nodeId);
      const settings = await viewed(own.daemon.ctx.nodeId);
      return (
        capped?.jobCapacity?.limit === 2 && settings?.jobCapacity?.limit === 4
      );
    });
    const capped = await viewed(joined.daemon.ctx.nodeId);
    assert.deepEqual(capped.jobCapacity, {
      limit: 2,
      source: 'node',
      node: 2,
      settings: 3,
      runnerSlots: 0,
    });
    const settings = await viewed(own.daemon.ctx.nodeId);
    assert.deepEqual(settings.jobCapacity, {
      limit: 4,
      source: 'settings',
      node: null,
      settings: 4,
      runnerSlots: 0,
    });
    const self = await viewed(primary.daemon.ctx.nodeId);
    assert.equal(self.jobCapacity.source, 'settings');
    assert.equal(self.jobCapacity.settings, 3);
  });
});

for (const outcome of ['complete', 'fail']) {
  it(`continues a mixed-version satellite lease after a primary restart (${outcome})`, async () => {
    await using home = await tempDaemonHome();
    const env = {
      VESPIARY_HOME: home.path,
      VESPIARY_LISTEN_PORT: '0',
      VESPIARY_SOCKET: home.socket,
    };
    /**
     * Start a new instance against the same primary store.
     * @returns {Promise<Daemon>}
     */
    const boot = () =>
      startDaemon({
        env,
        modules: [createClusterModule()],
        log: createLogger({ level: 'silent' }),
        handleSignals: false,
      });
    let daemon = await boot();
    try {
      const { services } = daemon.ctx;
      await createProject(services, 'demo');
      await services.queue.enqueue(
        { project: 'demo', title: 'Mixed version', prompt: 'test' },
        { by: 'test' }
      );
      const { token } = await services.tokens.create({
        label: 'previous-daemon',
        role: 'node',
      });
      const previous = createRemoteQueueClient({
        primaryUrl: daemon.url,
        token,
      });
      const joined = await previous.join({
        nodeId: 'n_previous',
        name: 'previous-daemon',
        nameFromHost: true,
        version: '0.3.0-rc.3',
        labels: [],
        capacity: 1,
      });
      for (const feature of [
        NODE_NAME_FEATURE,
        MEMORY_POOL_FEATURE,
        USAGE_SETTLEMENT_FEATURE,
        FAILURE_KIND_FEATURE,
      ]) {
        assert.ok(joined.primary.features?.includes(feature));
      }
      const job = await previous.lease({
        memory: { auto: false, free: 4_294_967_296, ceiling: 4_294_967_296 },
      });
      assert.ok(job?.memoryEstimate);
      const attempt = randomUUID();
      await previous.markRunning(job.id, job.leaseToken, {
        attempt,
        pid: 12345,
      });
      await daemon.stop();
      daemon = await boot();
      const resumed = createRemoteQueueClient({
        primaryUrl: daemon.url,
        token,
      });
      const leases = await resumed.leasedBy();
      assert.equal(leases[0]?.leaseToken, job.leaseToken);
      const memory = { peak: 1000, oom: false };
      if (outcome === 'complete') {
        const done = await resumed.complete(job.id, job.leaseToken, {
          attempt,
          memory,
        });
        assert.equal(done.state, 'succeeded');
      } else {
        const failed = await resumed.fail(job.id, job.leaseToken, {
          attempt,
          memory,
          error: 'failed',
          kind: 'process',
          retryable: false,
        });
        assert.equal(failed.state, 'failed');
        assert.equal(failed.failureKind, 'process');
      }
    } finally {
      await daemon.stop();
    }
  });
}

for (const provider of /** @type {const} */ (['codex', 'claude'])) {
  it(`holds satellite work for executing-node terms for ${provider}`, async () => {
    await using primary = await startTestDaemon({
      modules: [createClusterModule()],
    });
    await using satellite = await createTestServices();
    const { accounts, kv } = satellite.services;
    const account = await accounts.create({
      provider,
      label: 'legacy',
      authKind: 'api_key',
      secret: 'test',
    });
    const key = `${provider}:${account.id}`;
    await kv.set('integration.terms', key, { version: 'old' });
    const { token } = await primary.services.tokens.create({
      label: 'sat',
      role: 'node',
    });
    const client = createRemoteQueueClient({ primaryUrl: primary.url, token });
    await client.join({
      nodeId: 'n_terms',
      name: 'sat',
      labels: [],
      capacity: 1,
      version: VERSION,
    });
    const request = { accounts, unavailable: {} };
    await client.lease(request);
    const unused = await pendingReviews(satellite.services);
    assert.deepEqual(unused, []);
    await createProject(primary.services);
    const job = await primary.services.queue.enqueue(
      { project: 'demo', title: 'terms', prompt: 'run', provider },
      { by: 'test' }
    );
    const held = await client.lease(request);
    assert.equal(held, null);
    const waiting = await primary.services.jobs.get(job.id);
    assert.equal(waiting.state, 'queued');
    assert.equal(waiting.attempts, 0);
    const nodes = await primary.services.nodes.list();
    for (const { id } of nodes) {
      if (id !== 'n_terms') {
        await primary.services.nodes.setDraining(id, true, { by: 'test' });
      }
    }
    const response = await primary.adminFetch(`/api/v1/jobs/${job.id}`);
    const detail = await response.json();
    assert.equal(
      detail.accountHold,
      `${getProvider(provider).label} account terms need review on its node`
    );
    const pending = await pendingReviews(satellite.services);
    assert.deepEqual(
      pending.map(item => item.id),
      [`agent:${account.id}`]
    );
    await assert.rejects(accounts.pick(provider), { code: 'E_UNAVAILABLE' });
    await kv.set('integration.terms', key, {
      version: TERMS[provider].version,
    });
    // The primary's own unreviewed account must not block this satellite.
    await primary.services.accounts.create({
      provider,
      label: 'primary',
      authKind: 'cli_login',
    });
    const leased = await client.lease(request);
    assert.equal(leased?.id, job.id);
  });
}

it('records CPU readback after an early running transition', async () => {
  await using daemon = await startTestDaemon({
    modules: [createClusterModule()],
  });
  const project = await createProject(daemon.services);
  const { queue } = daemon.services;
  await queue.enqueue(
    { project: project.id, title: 'Readback', prompt: 'read' },
    { by: 'test' }
  );
  const job = await queue.lease({ nodeId: 'n1' });
  assert.ok(job);
  await queue.markRunning(job.id, job.leaseToken);
  const cpu = {
    cores: 3.5,
    actualCores: 2,
    affinity: '1-2',
    actualAffinity: null,
  };
  await queue.markRunning(job.id, job.leaseToken, {
    limits: {
      state: 'enforced',
      memoryMax: null,
      tasksMax: null,
      cpuQuota: '200%',
      detached: false,
      cpu,
    },
  });
  const response = await daemon.adminFetch(`/api/v1/jobs/${job.id}`);
  const detail = await response.json();
  assert.deepEqual(detail.resources.cpu, cpu);
});
