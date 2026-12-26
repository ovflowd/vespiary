import assert from 'node:assert/strict';
import { chmodSync, writeFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';

import { createClusterModule } from '#cluster/index.mjs';
import { createRemoteQueueClient } from '#cluster/remote-queue.mjs';
import { VERSION } from '#core/version.mjs';
import { createIntegrationsModule } from '#integrations/index.mjs';
import { pendingReviews } from '#services/terms.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { createProject } from '#test/services.mjs';
import { waitUntil } from '#test/wait.mjs';

import { createUpdatesModule, defaultUpdatesDeps } from '../index.mjs';
import { UpdatesRunner } from '../runner.mjs';
import { deleteRequest, getRequest } from '../state.mjs';
import { debianHost, fakeSystem } from './fake-system.mjs';
import { callUpdatesApi } from './updates-api.mjs';

/** @import { NodeInfo } from '#services/models.d.ts' */
/** @import { NodeReport } from '../types.d.ts' */
/** @import { FakeSystem } from './fake-system.mjs' */
/** @import { TestDaemon } from '#test/types.d.ts' */

it('refuses redirects on advisory and release lookups', async t => {
  const redirects = /** @type {unknown[]} */ ([]);
  /** @type {typeof fetch} */
  const fetcher = async (_url, init) => {
    redirects.push(init?.redirect);
    return Response.json({});
  };
  t.mock.method(globalThis, 'fetch', fetcher);
  const deps = defaultUpdatesDeps();
  await deps.fetchJson('https://api.osv.dev/v1/vulns/GHSA-test');
  await deps.postJson('https://api.osv.dev/v1/querybatch', {});
  await deps.fetchResponse('https://api.github.com/releases');
  assert.deepEqual(redirects, ['error', 'error', 'error']);
});

for (const ref of ['install', 'removed']) {
  it(`updates with stale claude:${ref} terms and prompts on use`, async t => {
    const daemon = await startTestDaemon({
      modules: [
        createIntegrationsModule(),
        createUpdatesModule({
          deps: fakeSystem(debianHost()),
          firstScanDelayMs: 3_600_000,
          tickMs: 3_600_000,
        }),
      ],
    });
    t.after(() => daemon.stop());
    /**
     * @param {string} path
     * @param {object} body
     * @returns {Promise<Response>}
     */
    const post = (path, body) =>
      daemon.adminFetch(`/api/v1/${path}`, { method: 'POST', body });
    const target = 'agent:claude';
    const apply = () => post('updates/apply', { target, confirm: target });
    const reviews = async () => {
      const items = await pendingReviews(daemon.services);
      return items.filter(item => item.kind === 'claude').map(item => item.id);
    };
    const scan = await post('updates/check', {});
    assert.equal(scan.status, 200);
    const initial = await reviews();
    assert.deepEqual(initial, []);
    await daemon.services.kv.set('integration.terms', `claude:${ref}`, {
      version: 'old',
    });
    const queued = await apply();
    assert.equal(queued.status, 202);
    const unused = await reviews();
    assert.deepEqual(unused, []);
    await assert.rejects(
      daemon.services.accounts.pick('claude'),
      /terms acknowledgement/
    );
    const pending = await reviews();
    assert.deepEqual(pending, ['install:claude']);
    const challenge = await post('integrations/terms/challenge', {
      kind: 'claude',
    });
    const { challengeId, termsVersion } = await challenge.json();
    const renewed = await post('integrations/install%3Aclaude/terms', {
      challengeId,
      termsVersion,
      accepted: true,
    });
    assert.equal(renewed.status, 200);
    const remaining = await reviews();
    assert.deepEqual(remaining, []);
    const login = await daemon.services.accounts.pick('claude');
    assert.equal(login, null);
  });
}

/**
 * Makes a stale Claude CLI report from a satellite.
 * @param {string} nodeId - Reported node ID
 * @param {string | null} source - Package source
 * @returns {NodeReport}
 */
const cliUpdateReport = (nodeId, source) => ({
  nodeId,
  checkedAt: 1,
  latestCheckedAt: 1,
  last: null,
  items: [
    {
      id: 'agent:claude',
      kind: /** @type {const} */ ('agent'),
      label: 'Claude Code',
      installed: '1.0.0',
      latest: '2.0.0',
      source,
      state: /** @type {const} */ ('outdated'),
      install: /** @type {const} */ ('npm'),
      path: '/home/s/.local/lib/node_modules/@anthropic-ai/claude-code/cli.js',
      applicable: true,
      command: null,
      note: null,
    },
  ],
});

describe('updates module', () => {
  /** @type {TestDaemon} */
  let daemon;
  /** @type {FakeSystem} */
  const host = { ...debianHost(), installedVersion: '2.0.0' };
  const deps = fakeSystem(host);

  /**
   * Calls the API on the daemon started for the current test.
   * @param {string} path - API path
   * @param {unknown} [body] - Request payload
   * @param {string} [method] - HTTP method
   * @returns {ReturnType<typeof callUpdatesApi>}
   */
  const call = (path, body, method) =>
    callUpdatesApi(daemon, path, body, method);

  before(async () => {
    daemon = await startTestDaemon({
      modules: [
        createClusterModule(),
        createUpdatesModule({
          deps,
          scanIntervalMs: 3_600_000,
          firstScanDelayMs: 3_600_000,
          tickMs: 20,
        }),
      ],
    });
    await createProject(daemon.services, 'demo');
  });

  after(async () => {
    await daemon.stop();
  });

  beforeEach(() => {
    deps.installs.length = 0;
  });

  it('serves release history independently of update checks and rejects unknown feeds', async () => {
    const offline = await call('/updates/releases/claude');
    assert.equal(offline.status, 200);
    assert.deepEqual(offline.body, { releases: [] });
    const invalid = await call('/updates/releases/unknown');
    assert.equal(invalid.status, 400);
  });

  it('lists every node, with no report before the first check', async () => {
    const { status, body } = await call('/updates');
    assert.equal(status, 200);
    assert.equal(body.nodes.length, 1);
    assert.equal(body.nodes[0].self, true);
    assert.equal(body.nodes[0].report, null);
    assert.equal(body.nodes[0].request, null);
  });

  it('checks this node now and serves the report', async () => {
    const { status, body } = await call('/updates/check', {});
    assert.equal(status, 200);
    assert.equal(body.queued, false);
    const ids = new Set(
      body.report.items.map((/** @type {any} */ item) => item.id)
    );
    assert.ok(ids.has('agent:claude'));
    assert.ok(ids.has('vespiary'));
    const listed = await call('/updates');
    assert.equal(listed.body.nodes[0].report.checkedAt, body.report.checkedAt);
  });

  it('wants the target typed to confirm, and refuses what the daemon does not update', async () => {
    const typo = await call('/updates/apply', {
      target: 'agent:claude',
      confirm: 'claude',
    });
    assert.equal(typo.status, 400);
    const codex = await call('/updates/apply', {
      target: 'agent:codex',
      confirm: 'agent:codex',
    });
    assert.equal(codex.status, 409);
    assert.match(
      codex.body.error.message,
      /sudo env NODE_DISABLE_COMPILE_CACHE=1 npm install/
    );
    const git = await call('/updates/apply', {
      target: 'system:git',
      confirm: 'system:git',
    });
    assert.equal(git.status, 409);
    assert.equal(
      git.body.error.details.command,
      'sudo apt-get update && sudo apt-get install --only-upgrade -y git'
    );
  });

  it('refuses to update now while a job uses the CLI', async () => {
    await daemon.services.queue.enqueue(
      { project: 'demo', title: 't', prompt: 'p', provider: 'claude' },
      { by: 'test' }
    );
    const leased = await daemon.services.queue.lease({
      nodeId: daemon.daemon.ctx.nodeId,
    });
    assert.ok(leased);
    const busy = await call('/updates/apply', {
      target: 'agent:claude',
      confirm: 'agent:claude',
    });
    assert.equal(busy.status, 409);
    assert.match(busy.body.error.message, /1 job\(s\) using claude/);

    const queued = await call('/updates/apply', {
      target: 'agent:claude',
      confirm: 'agent:claude',
      mode: 'after-drain',
    });
    assert.equal(queued.status, 202);
    const nodeId = daemon.daemon.ctx.nodeId;
    await waitUntil(async () => {
      const { body } = await call('/updates');
      return body.nodes[0].request?.state === 'waiting';
    });
    const node = await daemon.services.nodes.get(nodeId);
    assert.equal(node.draining, true, 'the node stops taking jobs');
    assert.equal(deps.installs.length, 0, 'nothing installs under a job');

    await daemon.services.queue.cancel(leased.id, { by: 'test' });
    await waitUntil(async () => {
      const { body } = await call('/updates');
      return body.nodes[0].request === null;
    });
    assert.equal(deps.installs.length, 1);
    const [step] = deps.installs;
    assert.deepEqual(step?.args, [
      'install',
      '--global',
      '--prefix',
      '/home/v/.local',
      '--no-fund',
      '--no-audit',
      '--allow-scripts=@anthropic-ai/claude-code',
      '@anthropic-ai/claude-code@2.0.0',
    ]);
    const undrained = await daemon.services.nodes.get(nodeId);
    assert.equal(undrained.draining, false, 'the node takes jobs again');
    const { body } = await call('/updates');
    assert.deepEqual(
      [body.nodes[0].report.last.ok, body.nodes[0].report.last.to],
      [true, '2.0.0']
    );
    const audits = await daemon.services.audit.list({});
    const actions = new Set(audits.map(entry => entry.action));
    assert.ok(actions.has('updates.apply'));
    assert.ok(actions.has('updates.applied'));
  });

  it('leaves other users no write access to what it installed', async t => {
    if (process.platform === 'win32') {
      t.skip('file modes');
      return;
    }
    const { config } = daemon.daemon.ctx;
    const { executor } = config;
    config.executor = { ...executor, agentUser: 'agent' };
    t.after(() => {
      config.executor = executor;
      Reflect.deleteProperty(deps.installs, 'push');
    });
    const file = join(daemon.home, '.installed');
    // The fake notes each install, as this one: it leaves an open file.
    deps.installs.push = () => {
      writeFileSync(file, '');
      chmodSync(file, 0o775);
      return 1;
    };
    const queued = await call('/updates/apply', {
      target: 'agent:claude',
      confirm: 'agent:claude',
    });
    assert.equal(queued.status, 202);
    await waitUntil(async () => {
      const { body } = await call('/updates');
      return body.nodes[0].request === null;
    });
    const { mode } = await stat(file);
    assert.equal((mode & 0o777).toString(8), '755');
  });

  it('names every orchestrator on this node that keeps the old CLI', async () => {
    await daemon.services.settings.update('orchestrator', {
      provider: 'claude',
      enabled: true,
      instances: [
        { id: 'night', provider: 'claude' },
        { id: 'idle', provider: 'claude', enabled: false },
        { id: 'other', provider: 'codex' },
      ],
    });
    try {
      const queued = await call('/updates/apply', {
        target: 'agent:claude',
        confirm: 'agent:claude',
      });
      assert.equal(queued.status, 202);
      await waitUntil(async () => {
        const { body } = await call('/updates');
        return body.nodes[0].request === null;
      });
      const { body } = await call('/updates');
      assert.equal(
        body.nodes[0].report.last.note,
        'the orchestrators on it keep the old version until they restart (vespiary orchestrator restart, vespiary orchestrators restart night)'
      );
    } finally {
      await daemon.services.settings.update('orchestrator', { instances: [] });
    }
  });

  it('cancels a pending update and undrains', async () => {
    const nodeId = daemon.daemon.ctx.nodeId;
    await daemon.services.queue.enqueue(
      { project: 'demo', title: 't2', prompt: 'p', provider: 'claude' },
      { by: 'test' }
    );
    const leased = await daemon.services.queue.lease({ nodeId });
    assert.ok(leased);
    const queued = await call('/updates/apply', {
      target: 'agent:claude',
      confirm: 'agent:claude',
      mode: 'after-drain',
    });
    assert.equal(queued.status, 202);
    const again = await call('/updates/apply', {
      target: 'agent:claude',
      confirm: 'agent:claude',
      mode: 'after-drain',
    });
    assert.equal(again.status, 409, 'one update at a time per node');
    const cancelled = await call(
      `/updates/requests/${nodeId}`,
      undefined,
      'DELETE'
    );
    assert.equal(cancelled.status, 204);
    const node = await daemon.services.nodes.get(nodeId);
    assert.equal(node.draining, false);
    const missing = await call(
      `/updates/requests/${nodeId}`,
      undefined,
      'DELETE'
    );
    assert.equal(missing.status, 404);
    await daemon.services.queue.cancel(leased.id, { by: 'test' });
  });

  it('does not install on a node undrained by hand while it waits', async () => {
    const nodeId = daemon.daemon.ctx.nodeId;
    await daemon.services.queue.enqueue(
      { project: 'demo', title: 't-undrain', prompt: 'p', provider: 'claude' },
      { by: 'test' }
    );
    const leased = await daemon.services.queue.lease({ nodeId });
    assert.ok(leased);
    const queued = await call('/updates/apply', {
      target: 'agent:claude',
      confirm: 'agent:claude',
      mode: 'after-drain',
    });
    assert.equal(queued.status, 202);
    await waitUntil(async () => {
      const { body } = await call('/updates');
      return body.nodes[0].request?.state === 'waiting';
    });
    await daemon.services.nodes.setDraining(nodeId, false, { by: 'owner' });
    await daemon.services.queue.cancel(leased.id, { by: 'test' });
    await waitUntil(async () => {
      const { body } = await call('/updates');
      return body.nodes[0].request?.state === 'draining';
    });
    const { body } = await call('/updates');
    assert.match(body.nodes[0].request.detail, /drain it or cancel/);
    assert.equal(deps.installs.length, 0, 'nothing installs undrained');

    await daemon.services.nodes.setDraining(nodeId, true, { by: 'owner' });
    await waitUntil(async () => {
      const listed = await call('/updates');
      return listed.body.nodes[0].request === null;
    });
    assert.equal(deps.installs.length, 1, 'it installs once drained again');
    const node = await daemon.services.nodes.get(nodeId);
    assert.equal(node.draining, false);
  });

  it('closes a request whose install throws, undrains and audits the failure', async () => {
    const nodeId = daemon.daemon.ctx.nodeId;
    host.installThrows = 'fetch failed';
    try {
      const queued = await call('/updates/apply', {
        target: 'agent:claude',
        confirm: 'agent:claude',
      });
      assert.equal(queued.status, 202);
      await waitUntil(async () => {
        const { body } = await call('/updates');
        return body.nodes[0].request === null;
      });
    } finally {
      delete host.installThrows;
    }
    assert.equal(deps.installs.length, 1, 'it is not retried');
    const { body } = await call('/updates');
    const last = body.nodes[0].report.last;
    assert.deepEqual([last.ok, last.error], [false, 'fetch failed']);
    const node = await daemon.services.nodes.get(nodeId);
    assert.equal(node.draining, false);
    const audits = await daemon.services.audit.list({
      action: 'updates.applied',
    });
    assert.ok(
      audits.some(entry => entry.data?.error === 'fetch failed'),
      'the failure is audited'
    );
  });

  it("refuses a version the CLI's installer does not know", async () => {
    host.readOnly = [];
    try {
      await call('/updates/check', {});
      const stable = await call('/updates/apply', {
        target: 'agent:codex',
        version: 'stable',
        confirm: 'agent:codex',
      });
      assert.equal(stable.status, 400);
      assert.match(stable.body.error.message, /invalid version stable/);
      const listed = await call('/updates');
      assert.equal(listed.body.nodes[0].request, null);
    } finally {
      host.readOnly = ['/usr'];
      await call('/updates/check', {});
    }
  });

  it('takes one of two applies at once, and undrains when it is cancelled', async () => {
    const nodeId = daemon.daemon.ctx.nodeId;
    await daemon.services.queue.enqueue(
      { project: 'demo', title: 't3', prompt: 'p', provider: 'claude' },
      { by: 'test' }
    );
    const leased = await daemon.services.queue.lease({ nodeId });
    assert.ok(leased);
    const body = {
      target: 'agent:claude',
      confirm: 'agent:claude',
      mode: 'after-drain',
    };
    const both = await Promise.all([
      call('/updates/apply', body),
      call('/updates/apply', body),
    ]);
    assert.deepEqual(both.map(result => result.status).toSorted(), [202, 409]);
    const cancelled = await call(
      `/updates/requests/${nodeId}`,
      undefined,
      'DELETE'
    );
    assert.equal(cancelled.status, 204);
    const node = await daemon.services.nodes.get(nodeId);
    assert.equal(node.draining, false, 'the drain is not left behind');
    await daemon.services.queue.cancel(leased.id, { by: 'test' });
  });

  /**
   * Registers a member that shares this daemon's store, with its own runner,
   * and has it report.
   *
   * @param {string} id - The member's node id
   * @returns {Promise<{ runner: UpdatesRunner, ctx: any, installs: unknown[] }>}
   * Its runner, its context and the installs it ran
   */
  const joinMember = async id => {
    await daemon.services.nodes.register({
      id,
      name: id,
      role: 'member',
      version: VERSION,
    });
    const memberDeps = fakeSystem({
      ...debianHost(),
      installedVersion: '2.0.0',
    });
    const runner = new UpdatesRunner(memberDeps);
    const ctx = { ...daemon.daemon.ctx, nodeId: id };
    await runner.scan(ctx, false);
    return { runner, ctx, installs: memberDeps.installs };
  };

  /**
   * Audit entries for a node's Claude Code.
   *
   * @param {string} action - The action
   * @param {string} nodeId - The node
   * @returns {Promise<any[]>} The entries
   */
  const auditsOf = async (action, nodeId) => {
    const entries = await daemon.services.audit.list({ action });
    return entries.filter(entry => entry.target === `${nodeId}:agent:claude`);
  };

  it('has a member sharing the store close a cancel of its request', async () => {
    const member = await joinMember('n_memberc');
    const apply = await call('/updates/apply', {
      node: 'n_memberc',
      target: 'agent:claude',
      confirm: 'agent:claude',
      mode: 'after-drain',
    });
    assert.equal(apply.status, 202);
    const undrain = await call('/nodes/n_memberc/undrain', {});
    assert.equal(undrain.status, 409, 'no undrain while an update is pending');
    assert.match(undrain.body.error.message, /vespiary updates cancel/);

    const cancel = await call(
      '/updates/requests/n_memberc',
      undefined,
      'DELETE'
    );
    assert.equal(cancel.status, 202);
    const asked = await auditsOf('updates.cancel.request', 'n_memberc');
    assert.equal(asked.length, 1, 'the cancel is audited when it is asked');
    const open = await auditsOf('updates.cancel', 'n_memberc');
    assert.equal(open.length, 0);

    await member.runner.tick(member.ctx);
    const closed = await getRequest(daemon.services, 'n_memberc');
    assert.equal(closed, null);
    const node = await daemon.services.nodes.get('n_memberc');
    assert.equal(node.draining, false, 'the member undrains it');
    const cancels = await auditsOf('updates.cancel', 'n_memberc');
    assert.equal(cancels.length, 1);
    assert.equal(member.installs.length, 0);
    const undrained = await call('/nodes/n_memberc/undrain', {});
    assert.equal(undrained.status, 200, 'undrains once the request closed');
    await daemon.services.nodes.remove('n_memberc', { by: 'test' });
  });

  it('never writes back a request another process dropped meanwhile', async () => {
    const member = await joinMember('n_memberd');
    const apply = await call('/updates/apply', {
      node: 'n_memberd',
      target: 'agent:claude',
      confirm: 'agent:claude',
      mode: 'after-drain',
    });
    assert.equal(apply.status, 202);
    const { nodes } = daemon.services;
    // Another process drops the request while this one checks the drain.
    const ctx = {
      ...member.ctx,
      services: {
        ...daemon.services,
        nodes: {
          ...nodes,
          /**
           * @param {string} id
           * @returns {Promise<NodeInfo>}
           */
          get: async id => {
            await deleteRequest(daemon.services, id);
            const node = await nodes.get(id);
            return node;
          },
        },
      },
    };

    await member.runner.tick(ctx);
    assert.equal(member.installs.length, 0, 'nothing installs');
    const gone = await getRequest(daemon.services, 'n_memberd');
    assert.equal(gone, null, 'not brought back as running');
    await daemon.services.nodes.remove('n_memberd', { by: 'test' });
  });

  it('is admin-only for checks and updates', async () => {
    const created = await daemon.services.tokens.create({
      label: 'reader',
      role: 'observer',
    });
    const read = await daemon.httpFetch('/api/v1/updates', {
      token: created.token,
    });
    assert.equal(read.status, 200);
    const apply = await daemon.httpFetch('/api/v1/updates/apply', {
      token: created.token,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ target: 'agent:claude', confirm: 'agent:claude' }),
    });
    assert.equal(apply.status, 403);
  });

  it('syncs a satellite: its report, a check, a request and its outcome', async t => {
    /** @type {unknown[]} */
    const heard = [];
    const stop = daemon.daemon.ctx.events.on('data.changed', ({ data }) => {
      if (data.area === 'updates') {
        heard.push(data);
      }
    });
    t.after(stop);
    const created = await daemon.services.tokens.create({
      label: 'sat',
      role: 'node',
    });
    const client = createRemoteQueueClient({
      primaryUrl: daemon.url,
      token: created.token,
    });
    await client.join({
      nodeId: 'n_satb',
      name: 'sat',
      labels: [],
      capacity: 1,
      version: VERSION,
    });
    const report = cliUpdateReport('spoofed', 'npm @anthropic-ai/claude-code');
    /**
     * Counts what open pages were told since the last call.
     *
     * @returns {number} The signals counted since the last call.
     */
    const signals = () => {
      const { length } = heard;
      heard.length = 0;
      return length;
    };
    const first = await client.syncUpdates({ report, request: null });
    assert.deepEqual(first, { request: null, check: false });
    assert.equal(signals(), 1, 'its report');

    const check = await call('/updates/check', { node: 'n_satb' });
    assert.equal(check.status, 202);
    const second = await client.syncUpdates({ report, request: null });
    assert.equal(second.check, true);
    assert.equal(signals(), 0, 'the same report again');

    const apply = await call('/updates/apply', {
      node: 'n_satb',
      target: 'agent:claude',
      confirm: 'agent:claude',
    });
    assert.equal(apply.status, 202);
    assert.equal(apply.body.request.version, '2.0.0');
    const sat = await daemon.services.nodes.get('n_satb');
    assert.equal(sat.draining, true);
    assert.ok(signals() > 0, 'the request');
    const handed = await client.syncUpdates({
      report,
      request: { id: apply.body.request.id, state: 'running', detail: null },
    });
    assert.equal(signals(), 1, 'it installs');
    await client.syncUpdates({
      report,
      request: { id: apply.body.request.id, state: 'running', detail: null },
    });
    assert.equal(signals(), 0, 'it still does');
    assert.equal(handed.request.id, apply.body.request.id);
    const listed = await call('/updates');
    const row = listed.body.nodes.find(
      (/** @type {any} */ node) => node.id === 'n_satb'
    );
    assert.equal(row.report.nodeId, 'n_satb', 'the bound node, not the claim');
    assert.equal(row.request.state, 'running');

    const done = await client.syncUpdates({
      report: {
        ...report,
        last: {
          requestId: apply.body.request.id,
          target: 'agent:claude',
          ok: true,
          from: '1.0.0',
          to: '2.0.0',
          at: 2,
        },
      },
      request: null,
    });
    assert.equal(done.request, null);
    assert.ok(signals() > 0, 'the outcome');
    const undrained = await daemon.services.nodes.get('n_satb');
    assert.equal(undrained.draining, false);
  });

  it('forgets the updates of a node that is removed', async () => {
    const created = await daemon.services.tokens.create({
      label: 'gone',
      role: 'node',
    });
    const client = createRemoteQueueClient({
      primaryUrl: daemon.url,
      token: created.token,
    });
    await client.join({
      nodeId: 'n_gone',
      name: 'gone',
      labels: [],
      capacity: 1,
      version: VERSION,
    });
    const report = cliUpdateReport('n_gone', null);
    await client.syncUpdates({ report, request: null });
    const apply = await call('/updates/apply', {
      node: 'n_gone',
      target: 'agent:claude',
      confirm: 'agent:claude',
    });
    assert.equal(apply.status, 202);
    const removed = await call('/nodes/n_gone', undefined, 'DELETE');
    assert.equal(removed.status, 204);
    // The audit follows the deletes, so wait for both.
    await waitUntil(async () => {
      const keys = await daemon.services.kv.keys('updates');
      const audits = await daemon.services.audit.list({
        action: 'updates.cancel',
      });
      return (
        !keys.some(key => key.endsWith(':n_gone')) &&
        audits.some(entry => entry.target === 'n_gone:agent:claude')
      );
    });
  });

  it('validates the sync body and wants a node token', async () => {
    const response = await daemon.httpFetch('/api/v1/cluster/updates', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ report: null }),
    });
    assert.equal(response.status, 401);
  });
});
