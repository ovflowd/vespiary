import assert from 'node:assert/strict';
import { mkdir, readFile, rm, rmdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { setTimeout } from 'node:timers/promises';

import { cli } from '#cli/__tests__/fixtures/cli.mjs';
import { unavailable } from '#core/errors.mjs';
import { readJson } from '#core/fs.mjs';
import { VERSION } from '#core/version.mjs';
import { dropJail } from '#executor/git-jail/index.mjs';
import { createGitModule } from '#git/index.mjs';
import { createSecurityModule } from '#security/index.mjs';
import { isolatedExecutor } from '#test/agent-launcher.mjs';
import { expectJson, startTestDaemon } from '#test/daemon.mjs';
import { createExecutorHarness, createSourceRepo } from '#test/executor.mjs';
import { useFixtureUmask } from '#test/host.mjs';
import { waitUntil } from '#test/wait.mjs';

import { nodeRules } from '../follow-rules.mjs';
import { createClusterModule } from '../index.mjs';
import {
  hookEgress,
  ruledProject,
  rulesState,
  settingsInForce,
  withOwnRules,
} from '../primary-rules.mjs';
import { getRemoteQueue } from '../queue.mjs';
import { createRemoteQueueClient } from '../remote-queue.mjs';
import { createSatelliteAgent } from '../satellite.mjs';

/** @import { TestContext } from 'node:test' */
/** @import { Project } from '#services/types.d.ts' */
/** @import { ExecutorHarness, TestDaemon } from '#test/types.d.ts' */
/** @import { RemoteQueueClient } from '../types.d.ts' */
/** @import { Job } from '#services/types.d.ts' */

const HOUR_MS = 3_600_000;

/** A satellite nobody gave a Git rule. */
const NO_RULES = {
  checks: [],
  prePush: [],
  repoPrePush: false,
  hookNetwork: /** @type {const} */ ('none'),
  hookHosts: [],
};

const by = { by: 'test' };

/**
 * @param {string[]} command - A pre-push hook's argv
 * @returns {{ command: string[]; }} A hook running the command.
 */
const hook = command => ({ command });

/**
 * @param {string[]} command - A pre-push hook's argv, with the defaults
 * @returns {{ command: string[]; cwd: string; timeoutSeconds: number; failure: 'block'; }} A stored hook running the command.
 */
const storedHook = command => ({
  command,
  cwd: '.',
  timeoutSeconds: 300,
  failure: /** @type {const} */ ('block'),
});

/**
 * @param {Record<string, unknown>} providerOverrides - A project's
 * @returns {Project} A project with those overrides.
 */
const projectWith = providerOverrides =>
  /** @type {Project} */ (
    /** @type {unknown} */ ({ name: 'demo', providerOverrides })
  );

/**
 * @param {'none' | 'allowlist' | 'all'} hookNetwork - How much
 * @param {string[]} [hookHosts] - The listed hosts
 * @returns {Parameters<typeof hookEgress>[1]} What hooks may reach
 */
const net = (hookNetwork, hookHosts = []) => ({ hookNetwork, hookHosts });

/**
 * @param {boolean} enabled @param {string} pattern - A command to ask about
 * @returns {{ security: { gate: { enabled: boolean; extraAsk: string[]; }; }; }} Settings with that gate.
 */
const gate = (enabled, pattern) => ({
  security: { gate: { enabled, extraAsk: [pattern] } },
});

/**
 * @param {number} timeoutSec - For approvals @param {number} jobTimeoutMin
 * @returns {{ messaging: { approvals: { timeoutSec: number; }; }; swarm: { jobTimeoutMin: number; }; }} Settings with those timeouts.
 */
const times = (timeoutSec, jobTimeoutMin) => ({
  messaging: { approvals: { timeoutSec } },
  swarm: { jobTimeoutMin },
});

/**
 * What a test starts, stopped in reverse order: the executor before the home
 * and the primary it works with.
 *
 * @param {TestContext} t - The test
 * @returns {AsyncDisposableStack} Its resources
 */
const resourcesOf = t => {
  const resources = new AsyncDisposableStack();
  t.after(() => resources.disposeAsync());
  return resources;
};

/**
 * @param {AsyncDisposableStack} resources - Test cleanup
 * @returns {Promise<TestDaemon>} The started daemon.
 */
const startPrimary = async resources => {
  const primary = await startTestDaemon({
    modules: [createClusterModule(), createGitModule(), createSecurityModule()],
  });
  resources.defer(() => primary.stop());
  return primary;
};

/**
 * A satellite whose heartbeats and executor the test drives.
 *
 * @param {AsyncDisposableStack} resources - Test cleanup
 * @param {TestDaemon} primary - Its primary
 * @param {{ name?: string, agentUser?: string | null }} [options] - Its name
 * and the `executor.agentUser` of its config
 * @returns {Promise<{ h: ExecutorHarness; agent: { runOnce: () => Promise<boolean>; isJoined: () => boolean; start: () => void; stop: () => Promise<void>; }; client: RemoteQueueClient; }>} The harness, executor and satellite controls.
 */
const joinSatellite = async (
  resources,
  primary,
  { name = 'satellite', agentUser = 'agent' } = {}
) => {
  const h = await createExecutorHarness({ isolated: agentUser !== null });
  resources.defer(() => h.cleanup());
  // With an agent user its Git runs in the jail, which is the process's: left
  // behind, it would stop the Git of the next test's home.
  resources.defer(() => dropJail(h.paths));
  const created = await primary.services.tokens.create({
    label: name,
    role: 'node',
  });
  Object.assign(h.ctx.config.cluster, {
    mode: 'satellite',
    nodeName: name,
    primaryUrl: primary.url,
    nodeToken: created.token,
    transport: 'https',
  });
  h.ctx.config.executor.agentUser = agentUser;
  h.ctx.nodeId = `n_${name}`;
  await h.services.settings.update('swarm', { memory: { pressureAvg10: 100 } });
  await h.services.nodes.register({
    id: h.ctx.nodeId,
    name,
    role: 'satellite',
    version: VERSION,
  });
  const security = createSecurityModule();
  await security.start?.(h.ctx);
  resources.defer(async () => security.stop?.());
  const client = /** @type {RemoteQueueClient} */ (getRemoteQueue(h.ctx));
  const agent = createSatelliteAgent(h.ctx, { client });
  return { h, agent, client };
};

/**
 * What the wrapper of a job is told to run, once the satellite launched it.
 *
 * @param {TestDaemon} primary - The primary
 * @param {ExecutorHarness} h - The satellite
 * @param {string} id - The job
 * @returns {Promise<any>} Its launch.json, and its Claude Code hooks
 */
const running = async (primary, h, id) => {
  /** @type {any} */
  let launch = null;
  await waitUntil(
    async () => {
      launch = await readJson(join(h.paths.job(id).dir, 'launch.json'), null);
      const { state } = await primary.services.jobs.get(id);
      return launch !== null && state === 'running';
    },
    { what: `job ${id} to run on the satellite` }
  );
  const files = h.paths.job(id);
  const settings = await readJson(join(files.dir, 'claude-settings.json'), {});
  return { ...launch, hooks: settings.hooks };
};

/**
 * Like `running`, and cancels the job after.
 *
 * @param {TestDaemon} primary - The primary
 * @param {ExecutorHarness} h - The satellite
 * @param {ReturnType<ExecutorHarness['executor']>} executor - Its executor
 * @param {string} id - The job
 * @returns {Promise<any>} The launch the job got.
 */
const launchOf = async (primary, h, executor, id) => {
  const launch = await running(primary, h, id);
  await primary.services.queue.cancel(id, by);
  await waitUntil(
    async () => {
      const status = await executor.status();
      return status.jobs.length === 0;
    },
    { what: `job ${id} to stop` }
  );
  return launch;
};

/**
 * A satellite with an API of its own, which heartbeats by itself.
 *
 * @param {AsyncDisposableStack} resources - Test cleanup
 * @param {TestDaemon} primary - Its primary
 * @returns {Promise<TestDaemon>} The started daemon.
 */
const startSatellite = async (resources, primary) => {
  const { token } = await primary.services.tokens.create({
    label: 'node',
    role: 'node',
  });
  const node = await startTestDaemon({
    env: {
      VESPIARY_CLUSTER_MODE: 'satellite',
      VESPIARY_PRIMARY_URL: primary.url,
      VESPIARY_NODE_TOKEN: token,
      VESPIARY_NODE_TRANSPORT: 'https',
    },
    modules: [
      createSecurityModule(),
      createClusterModule({ satellite: { intervalMs: 50, retryMinMs: 50 } }),
    ],
  });
  resources.defer(() => node.stop());
  return node;
};

/**
 * @param {TestDaemon} node - A satellite; its own entry of the cluster
 * @returns {Promise<any>} The node's own entry.
 */
const ownEntry = async node => {
  const status = await node.adminFetch('/api/v1/cluster/status');
  const { nodes } = await expectJson(status, 200);
  return nodes[0];
};

/** @param {ReturnType<typeof createSatelliteAgent>} agent - A satellite's */
const beat = async agent => {
  const reached = await agent.runOnce();
  assert.ok(reached, 'the satellite reached its primary');
};

/**
 * @param {ExecutorHarness} h - The node
 * @returns {Promise<any>} The gate's policy file.
 */
const gateFile = async h => {
  const text = await readFile(join(h.paths.home, 'gate.json'), 'utf8');
  return JSON.parse(text);
};

/**
 * @param {TestDaemon} primary - The primary
 * @param {string} [title] - The job
 * @param {Record<string, unknown>} [extra] - More of it
 * @returns {Promise<Job>} The queued job.
 */
const enqueue = (primary, title = 'x', extra = {}) =>
  primary.services.queue.enqueue(
    { project: 'demo', title, prompt: 'x', provider: 'claude', ...extra },
    by
  );

/**
 * @param {TestDaemon} primary @param {string} source - A repository
 * @returns {Promise<Project>} The created project.
 */
const createDemo = (primary, source) =>
  primary.services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: `file://${source}`,
  });

describe("the primary's rules on a satellite", () => {
  useFixtureUmask();

  it("hold for the next job, next to the node's own", async t => {
    const resources = resourcesOf(t);
    const primary = await startPrimary(resources);
    const source = await createSourceRepo();
    await createDemo(primary, source);
    await primary.services.settings.updateMany({
      security: { gate: { extraDeny: ['terraform destroy'] } },
      messaging: { approvals: { timeoutSec: 120 } },
      swarm: { jobTimeoutMin: 30 },
      mergeQueue: { checks: [['npm', 'test']] },
      gitPolicy: { prePush: [hook(['npm', 'run', 'lint'])] },
    });
    const { h, agent } = await joinSatellite(resources, primary);
    h.track(source);
    await h.services.settings.updateMany({
      security: { gate: { enabled: false, extraDeny: ['kubectl delete'] } },
      mergeQueue: { checks: [['node', '--check', 'a.mjs']] },
      gitPolicy: { prePush: [hook(['gitleaks', 'detect'])] },
    });
    await h.agentEnv({ FAKE_AGENT_SLEEP_MS: '60000' });
    const executor = await isolatedExecutor(resources, h);
    await beat(agent);
    const job = await enqueue(primary);
    await executor.start();
    const launch = await launchOf(primary, h, executor, job.id);

    assert.deepEqual(
      launch.prePush?.map((/** @type {any} */ item) => item.command),
      [
        ['npm', 'run', 'lint'],
        ['gitleaks', 'detect'],
      ]
    );
    assert.deepEqual(launch.gate?.commands, [
      ['npm', 'test'],
      ['node', '--check', 'a.mjs'],
    ]);
    assert.ok(launch.timeoutMs < HOUR_MS, 'the 30 minutes of the primary');
    assert.match(JSON.stringify(launch.hooks), / gate --scope job /);
    const config = await gateFile(h);
    assert.deepEqual(config.extraDeny, ['kubectl delete', 'terraform destroy']);
    assert.equal(config.approvalTimeoutSec, 120);
    const file = await stat(join(h.paths.home, 'gate.json'));
    assert.equal(file.mode & 0o777, 0o640, 'the agent user reads it');

    // A stricter time limit of the node stays, and the project's own checks
    // and hooks replace the defaults of both, as on any node.
    await h.services.settings.update('swarm', { jobTimeoutMin: 5 });
    const demo = await primary.services.projects.get('demo');
    await primary.services.projects.update(demo.id, {
      providerOverrides: {
        mergeQueue: { checks: [['cargo', 'test']] },
        gitPolicy: { prePush: [hook(['cargo', 'fmt'])] },
      },
    });
    const next = await enqueue(primary, 'next');
    const second = await launchOf(primary, h, executor, next.id);
    assert.ok(second.timeoutMs < HOUR_MS / 2, "the node's own 5 minutes");
    assert.deepEqual(second.gate.commands, [['cargo', 'test']]);
    assert.deepEqual(
      second.prePush.map((/** @type {any} */ item) => item.command),
      [['cargo', 'fmt']]
    );
  });

  it("run the node's own checks after the shorter list for jobs", async t => {
    const resources = resourcesOf(t);
    const primary = await startPrimary(resources);
    const source = await createSourceRepo();
    await createDemo(primary, source);
    await primary.services.projects.update('demo', {
      defaultBranch: 'main',
      pushBranches: true,
    });
    await primary.services.settings.update('mergeQueue', {
      enabled: true,
      baseBranches: ['main'],
      checks: [['npm', 'test']],
      firstFixModel: 'claude:other',
      jobChecks: [['npm', 'run', 'test:changed']],
      checkReaders: [
        { command: ['npm', 'run', 'test:changed'], reader: 'junit' },
      ],
      allowBaselineFailures: false,
    });
    const { h, agent } = await joinSatellite(resources, primary);
    h.track(source);
    await h.services.settings.update('mergeQueue', {
      checks: [['node', '--check', 'a.mjs']],
    });
    await h.agentEnv({ FAKE_AGENT_SLEEP_MS: '60000' });
    const executor = await isolatedExecutor(resources, h);
    await beat(agent);
    const job = await enqueue(primary);
    await executor.start();
    const launch = await launchOf(primary, h, executor, job.id);

    assert.equal(launch.gate?.firstFix?.target, 'claude:other');
    assert.deepEqual(launch.readers, ['junit', null]);
    assert.equal(launch.allowInherited, false);
    assert.deepEqual(launch.gate?.commands, [
      ['npm', 'run', 'test:changed'],
      ['node', '--check', 'a.mjs'],
    ]);
  });

  it('never read reports the primary did not ask for', async t => {
    const resources = resourcesOf(t);
    const primary = await startPrimary(resources);
    const source = await createSourceRepo();
    await createDemo(primary, source);
    await primary.services.settings.update('mergeQueue', {
      checks: [['npm', 'test']],
    });
    const { h, agent } = await joinSatellite(resources, primary);
    h.track(source);
    await h.services.settings.update('mergeQueue', {
      checkReaders: [{ command: ['npm', 'test'], reader: 'junit' }],
    });
    await h.agentEnv({ FAKE_AGENT_SLEEP_MS: '60000' });
    const executor = await isolatedExecutor(resources, h);
    await beat(agent);
    const job = await enqueue(primary);
    await executor.start();
    const launch = await launchOf(primary, h, executor, job.id);

    assert.equal(launch.readers, undefined);
  });

  it('come with each job, so a change holds for the next one, also when the daemon restarts', async t => {
    const resources = resourcesOf(t);
    const primary = await startPrimary(resources);
    const source = await createSourceRepo();
    await createDemo(primary, source);
    await primary.services.settings.updateMany(gate(false, 'theirs'));
    const { h, agent } = await joinSatellite(resources, primary, {
      agentUser: null,
    });
    h.track(source);
    await h.services.settings.updateMany(gate(false, 'own'));
    await h.agentEnv({ FAKE_AGENT_SLEEP_MS: '60000' });
    const first = h.executor();
    resources.defer(() => first.stop());
    await beat(agent);
    await first.start();
    // No heartbeat comes between this change and the job.
    await primary.services.settings.updateMany({
      ...times(120, 5),
      ...gate(true, 'terraform destroy'),
    });
    const job = await enqueue(primary);
    const launch = await running(primary, h, job.id);
    assert.match(JSON.stringify(launch.hooks), / gate --scope job /);
    const [hooked] = launch.hooks.PreToolUse[0].hooks;
    assert.equal(hooked.timeout, 180, 'longer than an approval may take');
    assert.ok(launch.timeoutMs < HOUR_MS / 2, 'the 5 minutes of the primary');
    const config = await gateFile(h);
    assert.deepEqual(config.extraAsk, ['own', 'terraform destroy']);

    const before = await first.status();
    await first.stop();
    const second = h.executor();
    resources.defer(() => second.stop());
    await second.start();
    // A job whose hooks look stale is stopped and started again by now.
    await setTimeout(1500);
    const after = await second.status();
    assert.equal(after.jobs.length, 1);
    assert.equal(after.jobs[0]?.pid, before.jobs[0]?.pid);
    await launchOf(primary, h, second, job.id);
  });

  it('come with the first job of a primary that was just updated, which goes back if they do not apply', async t => {
    const resources = resourcesOf(t);
    const h = await createExecutorHarness();
    resources.defer(() => h.cleanup());
    h.ctx.config.cluster.mode = 'satellite';
    const rules = {
      security: {
        gate: { enabled: true, extraAsk: [], extraDeny: ['(rm|dd)'] },
      },
      ...times(600, 30),
    };
    const lease = {
      job: { id: 'j_1', leaseToken: 'token' },
      project: { name: 'demo', providerOverrides: {} },
      gitRules: {},
      rules,
    };
    /** @type {any[]} */
    const failures = [];
    const client = createRemoteQueueClient({
      primaryUrl: 'https://primary.example.com',
      token: 'node-token',
      fetch: async (url, init) => {
        const path = String(url).split('/').at(-1);
        if (path === 'fail') {
          failures.push(JSON.parse(String(init?.body)));
        }
        return Response.json(
          path === 'info' ? { features: ['lease-terms'] } : lease
        );
      },
    });
    // What the primary served before its update.
    await client.info();
    const own = await nodeRules(h.ctx);
    const leased = await client.lease({ rules: own });
    assert.equal(leased?.id, 'j_1');
    const { security, swarm } = await settingsInForce(h.ctx);
    assert.deepEqual(security.gate.extraDeny, ['(rm|dd)']);
    assert.equal(swarm.jobTimeoutMin, 30);

    // A pattern only the primary's Node.js knows.
    rules.security.gate.extraDeny = ['(?<unclosed'];
    const refused = await client.lease({ rules: own });
    assert.equal(refused, null);
    assert.partialDeepStrictEqual(failures, [
      { jobId: 'j_1', leaseToken: 'token', retryable: true },
    ]);
    assert.match(failures[0].error, /invalid pattern "\(\?<unclosed"/);
    const state = rulesState(h.ctx);
    assert.equal(state.current, false, 'it leases nothing more');
    assert.match(String(state.problem), /invalid pattern/);
  });

  it('are there before the first job after a restart or an outage', async t => {
    const resources = resourcesOf(t);
    const primary = await startPrimary(resources);
    const source = await createSourceRepo();
    await createDemo(primary, source);
    const { h, agent } = await joinSatellite(resources, primary);
    h.track(source);
    await h.agentEnv({ FAKE_AGENT_SLEEP_MS: '60000' });
    await beat(agent);

    // The restarted daemon: its token is bound, so its executor can lease
    // before the first heartbeat.
    h.ctx.config = { ...h.ctx.config };
    const client = /** @type {RemoteQueueClient} */ (getRemoteQueue(h.ctx));
    const restarted = createSatelliteAgent(h.ctx, { client });
    const executor = await isolatedExecutor(resources, h);
    await primary.services.settings.update('security', {
      gate: { extraDeny: ['terraform destroy'] },
    });
    const job = await enqueue(primary);
    await executor.start();
    await setTimeout(1000);
    const waiting = await primary.services.jobs.get(job.id);
    assert.equal(waiting.state, 'queued');
    const before = await gateFile(h);
    assert.deepEqual(before.extraDeny, []);

    await beat(restarted);
    const after = await gateFile(h);
    assert.deepEqual(after.extraDeny, ['terraform destroy']);
    await launchOf(primary, h, executor, job.id);

    const { nodeHeartbeat } = client;
    client.nodeHeartbeat = async () => {
      throw unavailable('the primary restarts');
    };
    const reached = await restarted.runOnce();
    assert.equal(reached, false);
    // A lease already on its way still counts as before the outage.
    await setTimeout(500);
    const next = await enqueue(primary, 'after the outage');
    await setTimeout(1000);
    const held = await primary.services.jobs.get(next.id);
    assert.equal(held.state, 'queued');
    client.nodeHeartbeat = nodeHeartbeat;
    await beat(restarted);
    await launchOf(primary, h, executor, next.id);
  });

  it('keep hook jobs off a node without an agent user', async t => {
    const resources = resourcesOf(t);
    const primary = await startPrimary(resources);
    const source = await createSourceRepo();
    await createDemo(primary, source);
    await primary.services.settings.update('gitPolicy', {
      prePush: [hook(['npm', 'run', 'lint'])],
    });
    const plain = await joinSatellite(resources, primary, {
      name: 'plainbox',
      agentUser: null,
    });
    const isolated = await joinSatellite(resources, primary);
    plain.h.track(source);
    await isolated.h.agentEnv({ FAKE_AGENT_SLEEP_MS: '60000' });
    await beat(plain.agent);
    const other = plain.h.executor();
    resources.defer(() => other.stop());
    const job = await enqueue(primary);
    await other.start();
    const all = await primary.services.nodes.list();
    // The primary's own executor does not run here.
    const nodes = all.filter(node => node.role === 'satellite');
    const reason = 'no matching node has the agent user that Git hooks need';
    await waitUntil(
      async () => {
        const hold = await primary.services.queue.jobHold(job.id, nodes);
        return hold === reason;
      },
      { what: 'the queue to say why the job waits' }
    );
    const waiting = await primary.services.jobs.get(job.id);
    assert.deepEqual([waiting.state, waiting.attempts], ['queued', 0]);

    await beat(isolated.agent);
    const executor = await isolatedExecutor(resources, isolated.h);
    await executor.start();
    const launch = await launchOf(primary, isolated.h, executor, job.id);
    assert.equal(launch.prePush.length, 1);
  });

  it('only ever make a node stricter', async t => {
    const resources = resourcesOf(t);
    const primary = await startPrimary(resources);
    const { h, agent } = await joinSatellite(resources, primary);
    await primary.services.settings.updateMany(gate(false, 'theirs'));
    await h.services.settings.updateMany(gate(true, 'own'));
    await beat(agent);
    const kept = await gateFile(h);
    assert.equal(kept.enabled, true, 'the primary cannot turn the gate off');
    assert.deepEqual(kept.extraAsk, ['own', 'theirs']);

    await primary.services.settings.updateMany(gate(true, 'newer'));
    await h.services.settings.updateMany(gate(false, 'own'));
    await beat(agent);
    const turnedOn = await gateFile(h);
    assert.equal(turnedOn.enabled, true, 'nor can the node');
    assert.deepEqual(turnedOn.extraAsk, ['own', 'newer']);
    const own = await h.services.settings.get('security');
    assert.deepEqual(own.gate, {
      enabled: false,
      extraAsk: ['own'],
      extraDeny: [],
    });

    // Times: a node nobody set up follows the primary, a longer one too.
    const inForce = async () => {
      const { messaging, swarm } = await settingsInForce(h.ctx);
      return times(messaging.approvals.timeoutSec, swarm.jobTimeoutMin);
    };
    await primary.services.settings.updateMany(times(3600, 480));
    await beat(agent);
    const followed = await inForce();
    assert.deepEqual(followed, times(3600, 480));
    await h.services.settings.updateMany(times(60, 5));
    const stricter = await inForce();
    assert.deepEqual(stricter, times(60, 5));
    await h.services.settings.updateMany(times(7200, 960));
    const looser = await inForce();
    assert.deepEqual(looser, times(3600, 480));
  });

  it('end with a primary that sends none, such as an older one', async t => {
    const resources = resourcesOf(t);
    const primary = await startPrimary(resources);
    const { h, agent, client } = await joinSatellite(resources, primary);
    await primary.services.settings.updateMany({
      ...times(120, 30),
      ...gate(true, 'theirs'),
    });
    await beat(agent);
    const ruled = await settingsInForce(h.ctx);
    assert.equal(ruled.swarm.jobTimeoutMin, 30);

    const { nodeHeartbeat } = client;
    client.nodeHeartbeat = async update => {
      const answer = await nodeHeartbeat(update);
      return { ...answer, rules: undefined };
    };
    // The file cannot be replaced at first, and then the primary is away.
    const blocked = join(h.paths.home, 'gate.json');
    await rm(blocked);
    await mkdir(blocked);
    await beat(agent);
    assert.match(String(rulesState(h.ctx).problem), /gate\.json/);
    const { nodeHeartbeat: answered } = client;
    client.nodeHeartbeat = async () => {
      throw unavailable('the primary restarts');
    };
    await agent.runOnce();
    client.nodeHeartbeat = answered;
    await rmdir(blocked);
    await beat(agent);
    assert.equal(rulesState(h.ctx).problem, null);
    const own = await h.services.settings.getAll();
    const inForce = await settingsInForce(h.ctx);
    assert.deepEqual(inForce, own);
    const file = await gateFile(h);
    assert.deepEqual(file.extraAsk, []);
    assert.equal(file.approvalTimeoutSec, 600);
  });

  it('leave a project what it sets itself, and run what both sides ask for once', () => {
    const lint = storedHook(['npm', 'run', 'lint']);
    const leaks = storedHook(['gitleaks', 'detect']);
    const checks = [['npm', 'test']];
    const all = { checks, prePush: [lint], repoPrePush: true };
    const hooks = { prePush: [lint], repoPrePush: true };
    const older = { land: { checks: [['make']] } };
    const none = {
      mergeQueue: { checks: [] },
      gitPolicy: { prePush: [], repoPrePush: false },
    };
    const others = {
      mergeQueue: { enabled: true },
      gitPolicy: { delivery: 'pull-request' },
    };
    for (const [overrides, expected] of [
      [{}, { mergeQueue: { checks }, gitPolicy: hooks }],
      [older, { ...older, gitPolicy: hooks }],
      [none, none],
      [
        others,
        {
          mergeQueue: { enabled: true, checks },
          gitPolicy: { delivery: 'pull-request', ...hooks },
        },
      ],
    ]) {
      const { project } = ruledProject(projectWith(overrides), all);
      assert.deepEqual(project.providerOverrides, expected);
    }

    const git = {
      ...NO_RULES,
      checks: [['make'], ...checks],
      prePush: [lint, leaks],
      repoPrePush: true,
    };
    const answer = ruledProject(projectWith({}), {
      ...all,
      repoPrePush: false,
    });
    const joined = withOwnRules(answer, {
      current: () => true,
      follow: async () => null,
      git,
    });
    // Without a word about `repoPrePush`, the node's own holds.
    assert.deepEqual(joined.providerOverrides, {
      mergeQueue: { checks: [['npm', 'test'], ['make']] },
      gitPolicy: { prePush: [lint, leaks] },
    });
  });

  it('stop a node that cannot apply them, which says why', async t => {
    const resources = resourcesOf(t);
    const primary = await startPrimary(resources);
    const source = await createSourceRepo();
    await createDemo(primary, source);
    const { h, agent, client } = await joinSatellite(resources, primary, {
      agentUser: null,
    });
    h.track(source);
    const { nodeHeartbeat } = client;
    // A pattern only the primary's Node.js knows.
    client.nodeHeartbeat = async update => {
      const answer = await nodeHeartbeat(update);
      const rules = /** @type {any} */ (structuredClone(answer.rules));
      rules.security.gate.extraDeny = ['(?<unclosed'];
      return { ...answer, rules };
    };
    await h.agentEnv({ FAKE_AGENT_SLEEP_MS: '60000' });
    const executor = h.executor();
    resources.defer(() => executor.stop());
    await beat(agent);
    await executor.start();
    const job = await enqueue(primary);
    await beat(agent);
    await setTimeout(1000);
    const waiting = await primary.services.jobs.get(job.id);
    assert.equal(waiting.state, 'queued');
    const { stats } = await primary.services.nodes.get(h.ctx.nodeId);
    assert.match(String(stats.rulesProblem), /invalid pattern "\(\?<unclosed"/);

    client.nodeHeartbeat = nodeHeartbeat;
    await beat(agent);
    await launchOf(primary, h, executor, job.id);
    await beat(agent);
    const after = await primary.services.nodes.get(h.ctx.nodeId);
    assert.equal(after.stats.rulesProblem, null);
  });

  it('are nothing to wait for with an older primary, and an older node still gets the Git rules', async t => {
    const answer = {
      job: { id: 'j_1' },
      project: {
        name: 'demo',
        providerOverrides: { gitPolicy: { prePush: [] } },
      },
    };
    const older = createRemoteQueueClient({
      primaryUrl: 'https://primary.example.com',
      token: 'node-token',
      fetch: async url =>
        Response.json(
          String(url).endsWith('/info') ? { features: ['lease-terms'] } : answer
        ),
    });
    await older.info();
    const own = {
      checks: [['make']],
      prePush: [],
      repoPrePush: true,
      hookNetwork: /** @type {const} */ ('all'),
      hookHosts: [],
    };
    const leased = await older.lease({
      rules: { current: () => false, follow: async () => null, git: own },
    });
    assert.deepEqual(leased?.project, answer.project);

    const resources = resourcesOf(t);
    const primary = await startPrimary(resources);
    const source = await createSourceRepo();
    resources.defer(() => rm(source, { recursive: true, force: true }));
    await createDemo(primary, source);
    const { token } = await primary.services.tokens.create({
      label: 'older',
      role: 'node',
    });
    const node = createRemoteQueueClient({ primaryUrl: primary.url, token });
    await node.join({ nodeId: 'n_older', name: 'older', version: '0.3.0' });
    await node.nodeHeartbeat({ stats: { cpu: { pct: 1 } } });
    await enqueue(primary);
    const plain = await node.lease({ capacity: 9 });
    assert.deepEqual(plain?.project.providerOverrides, {}, 'nothing to add');

    await primary.services.settings.updateMany({
      mergeQueue: { checks: [['npm', 'test']] },
      gitPolicy: { repoPrePush: true },
    });
    const hosts = { hookNetwork: 'allowlist', hookHosts: ['a.test'] };
    await primary.services.projects.update('demo', {
      providerOverrides: { gitPolicy: hosts },
    });
    await enqueue(primary);
    const ruled = await node.lease({ capacity: 9 });
    assert.deepEqual(ruled?.project.providerOverrides, {
      mergeQueue: { checks: [['npm', 'test']] },
      gitPolicy: { repoPrePush: true },
    });

    // A newer node takes what hooks may reach from beside the project.
    await enqueue(primary);
    const newer = await node.lease({
      capacity: 9,
      rules: { current: () => true, follow: async () => null, git: own },
    });
    assert.partialDeepStrictEqual(newer?.project.providerOverrides, {
      gitPolicy: hosts,
    });
  });

  it('say on the node itself why they do not apply', async t => {
    const resources = resourcesOf(t);
    // Without its security module, it takes a pattern no node can read.
    const primary = await startTestDaemon({ modules: [createClusterModule()] });
    resources.defer(() => primary.stop());
    await primary.services.settings.updateMany(gate(true, '(?<unclosed'));
    const node = await startSatellite(resources, primary);
    await waitUntil(async () => {
      const { stats, primaryRules } = await ownEntry(node);
      return (
        primaryRules === null &&
        /invalid pattern "\(\?<unclosed"/.test(stats.rulesProblem)
      );
    });
  });

  it("show beside the node's own settings, there and in its CLI", async t => {
    const resources = resourcesOf(t);
    const primary = await startPrimary(resources);
    await primary.services.settings.updateMany({
      security: { gate: { extraDeny: ['terraform destroy'] } },
      swarm: { jobTimeoutMin: 30 },
    });
    const node = await startSatellite(resources, primary);
    const env = { VESPIARY_SOCKET: node.socket };
    const path = 'swarm.jobTimeoutMin';
    await waitUntil(async () => {
      const result = await cli(['config', 'get', path], { env });
      assert.equal(result.stdout, '240\n', "a script reads the node's own");
      return /the primary sets 30\b/.test(result.stderr);
    });
    const one = await cli(['config', 'get', path, '--json'], { env });
    assert.partialDeepStrictEqual(one.json(), { value: 240, fromPrimary: 30 });
    const all = await cli(['config', 'get'], { env });
    assert.match(all.stderr, /"extraDeny":\["terraform destroy"\]/);

    const checked = await node.adminFetch('/api/v1/security/gate/check', {
      method: 'POST',
      body: { command: 'terraform destroy' },
    });
    const verdict = await expectJson(checked, 200);
    assert.equal(verdict.decision, 'deny');
    const entry = await ownEntry(node);
    assert.equal(entry.primaryRules.swarm.jobTimeoutMin, 30);
    assert.equal(entry.stats.rulesProblem, null);

    // The primary has none of its own to show.
    const plain = await cli(['config', 'get', path, '--json'], {
      env: { VESPIARY_SOCKET: primary.socket },
    });
    assert.deepEqual(Object.keys(plain.json()), ['path', 'value', 'version']);
  });
});

it('applies leased test readers alongside inherited checks', () => {
  const checks = [['npm', 'test']];
  const comparison = {
    checkReaders: [
      { command: checks[0], reader: /** @type {const} */ ('node') },
    ],
    allowBaselineFailures: false,
    pauseOnRedBase: true,
  };
  const answer = {
    project: projectWith({ mergeQueue: { checks } }),
    gitRules: { checks },
    comparison,
  };
  const joined = withOwnRules(answer, {
    current: () => true,
    follow: async () => null,
    git: NO_RULES,
  });
  assert.deepEqual(joined.providerOverrides, {
    mergeQueue: { checks, ...comparison },
  });
});

it('lets the hooks of a leased job reach what node and primary allow', () => {
  /**
   * @param {ReturnType<typeof net>} primary - The primary's setting
   * @param {ReturnType<typeof net>} own - The satellite's
   * @returns {unknown} What the job's project says of its hooks
   */
  const joined = (primary, own) =>
    withOwnRules(
      {
        project: projectWith({}),
        gitRules: {},
        hookEgress: hookEgress(projectWith({}), primary),
      },
      {
        current: () => true,
        follow: async () => null,
        git: { ...NO_RULES, ...own },
      }
    ).providerOverrides.gitPolicy;
  const two = net('allowlist', ['a.test', 'B.test']);
  const other = net('allowlist', ['b.test', 'c.test']);

  assert.deepEqual(joined(net('all'), net('none')), net('none'));
  assert.deepEqual(joined(net('none'), net('all')), net('none'));
  assert.deepEqual(joined(net('all'), net('all')), net('all'));
  assert.deepEqual(joined(two, net('all')), two);
  assert.deepEqual(joined(net('all'), two), two);
  assert.deepEqual(joined(two, other), net('allowlist', ['B.test']));

  const project = projectWith({ gitPolicy: { hookNetwork: 'none' } });
  assert.deepEqual(hookEgress(project, two), net('none', two.hookHosts));
});
