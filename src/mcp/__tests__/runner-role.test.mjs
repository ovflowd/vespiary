import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import { startTestDaemon } from '#test/daemon.mjs';
import { createProject } from '#test/services.mjs';

import { createMcpModule } from '../index.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */

/**
 * An MCP client with a bearer token.
 *
 * @param {string} url - The daemon
 * @param {string} token - The token
 * @returns {Promise<Client>} The connected client
 */
const connect = async (url, token) => {
  const client = new Client({ name: 'vespiary-test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  });

  await client.connect(transport);

  return client;
};

/**
 * Calls a tool and flattens its answer.
 *
 * @param {Client} client - The client
 * @param {string} name - The tool
 * @param {Record<string, unknown>} [args] - Its input
 * @returns {Promise<{ text: string, data: any, isError: boolean }>} The answer
 */
const call = async (client, name, args = {}) => {
  const response = await client.callTool({ name, arguments: args });
  const content = /** @type {{ text: string }[]} */ (response.content);

  return {
    text: content.map(part => part.text).join('\n'),
    data: response.structuredContent,
    isError: Boolean(response.isError),
  };
};

describe('the runner MCP role', () => {
  /** @type {TestDaemon} */
  let d;
  /** @type {Client} */
  let one;
  /** @type {Client} */
  let two;
  /** @type {Client} */
  let orchestrator;
  /** @type {string} */
  let oneToken;
  /** @type {string} */
  let poolId;

  before(async () => {
    d = await startTestDaemon({ modules: [createMcpModule()] });
    await createProject(d.services, 'demo');
    const pool = await d.services.runners.addPool({
      node: d.daemon.ctx.nodeId,
      kind: 'claude',
      name: 'pool',
      instances: 2,
    });
    poolId = pool.id;
    const first = await d.services.tokens.create({
      label: 'runner 1',
      role: 'runner',
      scope: `runner:${pool.id}/1`,
    });
    const second = await d.services.tokens.create({
      label: 'runner 2',
      role: 'runner',
      scope: `runner:${pool.id}/2`,
    });
    const orch = await d.services.tokens.create({
      label: 'orchestrator',
      role: 'orchestrator',
    });
    oneToken = first.token;
    one = await connect(d.url, first.token);
    two = await connect(d.url, second.token);
    orchestrator = await connect(d.url, orch.token);
  });

  after(async () => {
    for (const client of [one, two, orchestrator]) {
      await client.close();
    }
    await d.stop();
  });

  it('sees only its own tools and no REST route', async () => {
    const listed = await one.listTools();
    assert.deepEqual(listed.tools.map(tool => tool.name).toSorted(), [
      'get_replies',
      'my_requests',
      'post_request',
      'runner_inbox',
      'runner_peers',
      'runner_send',
      'runner_status',
    ]);

    for (const path of [
      '/api/v1/status',
      '/api/v1/queue',
      '/api/v1/requests',
    ]) {
      const response = await d.httpFetch(path, { token: oneToken });
      assert.equal(response.status, 403, path);
    }

    assert.equal(
      one.getServerCapabilities()?.resources,
      undefined,
      'no resources, not even the whole board'
    );
    await assert.rejects(one.readResource({ uri: 'vespiary://board' }));

    const status = await call(one, 'runner_status');
    assert.equal(status.isError, false, status.text);
    assert.equal(status.data.runner, 'pool/1');
  });

  it('reads only its own requests', async () => {
    const posted = await call(one, 'post_request', {
      title: 'deploy',
      text: 'please deploy main',
      account_id: 'someone-else',
    });
    assert.equal(posted.isError, false, posted.text);
    const request = await d.services.requests.get(posted.data.id);
    assert.match(String(request.accountRef), /^runner:/);

    const theirs = await call(two, 'get_replies', { id: posted.data.id });
    assert.equal(theirs.isError, true);
    const mine = await call(one, 'my_requests');
    assert.equal(mine.data.requests.length, 1);
  });

  it('holds jobs the orchestrator queues while a runner request is open until approved', async () => {
    const queued = await call(orchestrator, 'queue_enqueue', {
      project: 'demo',
      title: 'deploy main',
      prompt: 'deploy it',
    });
    assert.equal(queued.isError, false, queued.text);
    assert.match(queued.text, /waits for a human/);
    const job = await d.services.queue.list({ state: 'parked' });
    assert.equal(job.length, 1);
    const ref = queued.data.approvalRef;
    const approval = await d.services.approvals.get(ref);
    assert.equal(approval.kind, 'runner.job');
    assert.equal(approval.jobId, job[0]?.id);

    for (const tool of ['queue_resume', 'job_retry']) {
      const around = await call(orchestrator, tool, { id: job[0]?.id });
      assert.equal(around.isError, true, `${tool}: ${around.text}`);
      assert.match(around.text, /approve a remote runner's work/);
    }
    const stillParked = await d.services.queue.list({ state: 'parked' });
    assert.equal(stillParked.length, 1);

    await d.services.approvals.decide(ref, {
      approve: true,
      by: 'alice',
      via: 'cli',
      roles: ['owner'],
    });
    const settled = await d.services.runners.settleHeldJobs();
    assert.deepEqual(settled.released, [job[0]?.id]);
    const queuedNow = await d.services.queue.list({ state: 'queued' });
    assert.equal(queuedNow.length, 1);
  });

  it('cancels a held job when its approval is denied, keeps holding for the window after runner requests close', async () => {
    const queued = await call(orchestrator, 'queue_enqueue', {
      project: 'demo',
      title: 'second',
      prompt: 'more',
    });
    await d.services.approvals.decide(queued.data.approvalRef, {
      approve: false,
      by: 'alice',
      via: 'cli',
      roles: ['owner'],
    });
    const settled = await d.services.runners.settleHeldJobs();
    assert.equal(settled.cancelled.length, 1);
    const [denied] = settled.cancelled;

    for (const tool of ['queue_resume', 'job_retry', 'job_rerun']) {
      const around = await call(orchestrator, tool, { id: denied });
      assert.equal(around.isError, true, `${tool}: ${around.text}`);
      assert.match(around.text, /approve a remote runner's work/);
    }
    const resumed = await d.services.queue.resume(
      /** @type {string} */ (denied),
      { by: 'admin' },
      { release: true }
    );
    assert.equal(resumed.state, 'queued');
    await d.services.queue.cancel(resumed.id, { by: 'admin' });
    const again = await d.services.queue.retry(resumed.id, {
      by: 'orchestrator',
    });
    assert.equal(again.state, 'queued', 'a released hold stays released');
    await d.services.queue.cancel(again.id, { by: 'admin' });
    const rerun = await call(orchestrator, 'job_rerun', { id: again.id });
    assert.equal(rerun.isError, false, rerun.text);
    assert.match(rerun.text, /waits for a human/);
    assert.ok(rerun.data.approvalRef, 'a rerun is held like any queued job');
    assert.equal(rerun.data.job.state, 'parked');
    await d.services.queue.cancel(rerun.data.job.id, { by: 'admin' });

    const open = await d.services.requests.listOpen();
    for (const request of open) {
      await d.services.requests.close(request.id, { by: 'admin' });
    }
    const settings = await d.services.settings.get('runners');
    assert.equal(settings.approval.windowMin, 1440);
    const later = await call(orchestrator, 'queue_enqueue', {
      project: 'demo',
      title: 'after the request closed',
      prompt: 'later',
    });
    assert.ok(later.data.approvalRef, 'a closed request still holds jobs');
    await d.services.queue.cancel(later.data.job.id, { by: 'admin' });

    await sleep(5);
    const exposure = await d.services.runners.exposure(1);
    assert.equal(exposure.tainted, false);
  });

  it('lets runner sessions message each other, never a later session', async () => {
    const sent = await call(one, 'runner_send', {
      to: 'pool/2',
      text: 'hello from 1',
    });
    assert.equal(sent.isError, false, sent.text);
    const inbox = await call(two, 'runner_inbox');
    assert.deepEqual(
      inbox.data.messages.map((/** @type {any} */ item) => item.text),
      ['hello from 1']
    );
    const own = await call(one, 'runner_inbox');
    assert.equal(own.data.messages.length, 0);

    await d.services.tokens.revokeScope(`runner:${poolId}/2`);
    const later = await d.services.tokens.create({
      label: 'runner 2 again',
      role: 'runner',
      scope: `runner:${poolId}/2`,
    });
    const next = await connect(d.url, later.token);
    const fresh = await call(next, 'runner_inbox');
    await next.close();
    assert.equal(fresh.data.messages.length, 0);
  });

  it('names as peers the busy sessions and running standalone slots of pools with MCP, by their kind', async () => {
    const node = d.daemon.ctx.nodeId;
    const pools = [
      { kind: 'codex', name: 'servers' },
      { kind: 'github', name: 'ci', options: { scope: 'org:acme' } },
    ];
    /** @type {[string, number, string][]} */
    const states = [
      ['pool', 2, 'busy'],
      ['servers', 1, 'running'],
      ['ci', 1, 'busy'],
    ];

    for (const pool of pools) {
      await d.services.runners.addPool({ node, instances: 1, ...pool });
    }

    for (const [name, n, state] of states) {
      const pool = await d.services.runners.getPool(name);
      await d.services.runners.recordSlotStatus(pool.id, n, { state });
    }

    const peers = await call(one, 'runner_peers');
    assert.equal(peers.isError, false, peers.text);
    assert.deepEqual(peers.data.peers.toSorted(), ['pool/2', 'servers/1']);

    const servers = await d.services.runners.getPool('servers');
    await d.services.runners.updatePool(servers.id, { mcp: false });
    const without = await call(one, 'runner_peers');
    assert.deepEqual(without.data.peers, ['pool/2'], 'no MCP, no inbox');

    for (const { name } of pools) {
      const pool = await d.services.runners.getPool(name);
      await d.services.runners.removePool(pool.id);
    }
  });
});
