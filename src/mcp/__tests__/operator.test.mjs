import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { allowToken } from '#test/allow-token.mjs';
import { approve, startTestDaemon } from '#test/daemon.mjs';
import { call, connect, ok } from '#test/mcp-client.mjs';
import { createProject } from '#test/services.mjs';
import { withStore } from '#test/sessions.mjs';
import { addRequest } from '#updates/state.mjs';

import { createMcpModule } from '../index.mjs';
import { TOOLS } from '../server.mjs';

/** @import { Client } from '@modelcontextprotocol/sdk/client/index.js' */
/** @import { TestDaemon } from '#test/types.d.ts' */

describe('MCP for people: the operator role and its tools', () => {
  /** @type {TestDaemon} */
  let d;
  /** @type {Client} */
  let operator;
  /** @type {Client} */
  let observer;
  /** @type {Client} */
  let admin;

  before(async () => {
    d = await startTestDaemon({ modules: [createMcpModule()] });
    await createProject(d.services, 'demo');
    /** @type {Record<string, string>} */
    const tokens = {};
    for (const role of /** @type {const} */ ([
      'operator',
      'observer',
      'admin',
    ])) {
      const created = await d.services.tokens.create({ label: role, role });
      await withStore(d, store => allowToken(store, created.id));
      tokens[role] = created.token;
    }
    operator = await connect(d.url, tokens.operator);
    observer = await connect(d.url, tokens.observer);
    admin = await connect(d.url, tokens.admin);
  });

  after(async () => {
    await operator.close();
    await observer.close();
    await admin.close();
    await d.stop();
  });

  it('declares on every tool whether it only reads or may destroy, and if it reaches outside', () => {
    // Denying refuses what waits on an approval, the safe way: it acts at once.
    const unconfirmed = new Set(['approval_deny', 'memory_forget']);
    for (const tool of TOOLS) {
      const { readOnlyHint, destructiveHint, openWorldHint } = tool.annotations;
      assert.ok(
        readOnlyHint === true || typeof destructiveHint === 'boolean',
        `${tool.name} says neither readOnlyHint nor destructiveHint`
      );
      assert.equal(typeof openWorldHint, 'boolean', tool.name);
      assert.equal(
        Boolean(tool.confirm),
        Boolean(destructiveHint) &&
          tool.access !== 'runner' &&
          !unconfirmed.has(tool.name),
        `${tool.name}: destructive tools say how they are confirmed`
      );
    }
  });

  it('gives an operator the operator instructions and refuses what it may not do', async () => {
    assert.match(operator.getInstructions() ?? '', /operator, on behalf/);
    const ack = await call(operator, 'ack_jobs', { ids: ['j_x'] });
    assert.equal(ack.isError, true);
    assert.match(ack.text, /not found/);
    const audit = await call(operator, 'audit_list', {});
    assert.equal(audit.isError, true);
    const cancel = await call(observer, 'queue_cancel', { id: 'j_x' });
    assert.equal(cancel.isError, true);
  });

  it('pages jobs in every state, and deletes finished ones once a human approves', async () => {
    const job = await d.services.queue.enqueue(
      { project: 'demo', title: 'old work', prompt: 'p' },
      { by: 'test' }
    );
    await d.services.queue.cancel(job.id, { by: 'test' });

    const listed = await ok(observer, 'jobs_list', { state: ['cancelled'] });
    assert.deepEqual(
      listed.data.jobs.map((/** @type {any} */ item) => item.id),
      [job.id]
    );
    assert.match(listed.text, /Jobs 1 to 1 of 1/);
    const searched = await ok(observer, 'jobs_list', { search: 'OLD WORK' });
    assert.deepEqual(
      searched.data.jobs.map((/** @type {any} */ item) => item.id),
      [job.id]
    );
    const missed = await ok(observer, 'queue_list', {
      state: ['cancelled'],
      search: 'new work',
    });
    assert.deepEqual(missed.data.jobs, []);
    assert.equal(missed.text, 'No jobs match the search "new work".');
    const both = await call(observer, 'jobs_list', { before: 'a', after: 'b' });
    assert.match(both.text, /before or after, not both/);

    const missing = await call(operator, 'job_delete', {});
    assert.match(missing.text, /pass ids, or all/);

    const asked = await ok(operator, 'job_delete', { ids: [job.id] });
    assert.equal(asked.data.status, 'pending');
    const approval = await d.services.approvals.get(asked.data.ref);
    assert.equal(approval.kind, 'mcp.confirm');
    assert.match(
      approval.summary,
      /Delete 1 finished job\(s\) from the history: .*asked over MCP by operator \(operator, from a client calling itself "node"\)$/
    );
    assert.equal(approval.requestedBy, 'token:operator');
    const kept = await d.services.jobs.get(job.id);
    assert.equal(kept.state, 'cancelled');

    const other = await call(operator, 'job_delete', {
      ids: ['j_other'],
      approval_ref: asked.data.ref,
    });
    assert.match(other.text, /E_FORBIDDEN: .*different call/);

    await approve(d, asked.data.ref);
    const deleted = await ok(operator, 'job_delete', {
      ids: [job.id],
      approval_ref: asked.data.ref,
    });
    assert.equal(deleted.data.deleted, 1);
    await assert.rejects(d.services.jobs.get(job.id), /not found/);
    const again = await call(operator, 'job_delete', {
      ids: [job.id],
      approval_ref: asked.data.ref,
    });
    assert.match(again.text, /already used/);

    const entries = await d.services.audit.list({ action: 'jobs.delete' });
    assert.equal(entries[0]?.actor, 'token:operator');
    assert.equal(entries[0]?.via, 'mcp');
  });

  it('refuses newly finished jobs under an approved history filter', async () => {
    const project = await createProject(d.services, 'history');
    const actor = { by: 'test' };
    const job = await d.services.queue.enqueue(
      { project: project.id, title: 'late', prompt: 'p' },
      actor
    );
    const args = { project: project.name, all: true };
    const asked = await ok(operator, 'job_delete', args);
    const approval = await d.services.approvals.get(asked.data.ref);
    assert.equal(approval.detail.target, project.id);
    await approve(d, asked.data.ref);
    await d.services.queue.cancel(job.id, actor);
    const refused = await call(operator, 'job_delete', {
      ...args,
      approval_ref: asked.data.ref,
    });
    assert.match(refused.text, /E_CONFLICT/);
    const kept = await d.services.jobs.get(job.id);
    assert.equal(kept.state, 'cancelled');
  });

  it('cancels a job for the orchestrator at once, but an operator only once a human approves', async () => {
    const job = await d.services.queue.enqueue(
      { project: 'demo', title: 'to cancel', prompt: 'p' },
      { by: 'test' }
    );
    const asked = await ok(operator, 'queue_cancel', { id: job.id });
    assert.equal(asked.data.status, 'pending');
    assert.match(
      asked.text,
      /call queue_cancel again with the same arguments and approval_ref/i
    );
    const still = await d.services.jobs.get(job.id);
    assert.equal(still.state, 'queued');
    const held = await d.services.approvals.get(asked.data.ref);
    assert.equal(held.detail.whole, true, 'the summary says all a yes does');
    const reasoned = await ok(operator, 'queue_cancel', {
      id: job.id,
      reason: 'stale',
    });
    const partial = await d.services.approvals.get(reasoned.data.ref);
    assert.equal(partial.detail.whole, undefined, 'the reason is not in it');
    const linked = await d.services.queue.enqueue(
      { project: 'demo', title: 'see https://example.test/a?b=1', prompt: 'p' },
      { by: 'test' }
    );
    const masked = await ok(operator, 'queue_cancel', { id: linked.id });
    const cut = await d.services.approvals.get(masked.data.ref);
    assert.equal(cut.detail.whole, undefined, 'masking cut its summary');
    await d.services.queue.cancel(linked.id, { by: 'test' });

    await d.services.approvals.decide(asked.data.ref, {
      approve: false,
      by: 'owner',
      via: 'socket',
      roles: ['owner'],
    });
    const denied = await ok(operator, 'queue_cancel', {
      id: job.id,
      approval_ref: asked.data.ref,
    });
    assert.equal(denied.data.status, 'denied');
    const untouched = await d.services.jobs.get(job.id);
    assert.equal(untouched.state, 'queued');

    const queued = await ok(operator, 'queue_enqueue', {
      project: 'demo',
      title: 'from an operator',
      prompt: 'p',
    });
    assert.equal(queued.data.job.createdBy, 'token:operator');
    const moved = await ok(operator, 'queue_set_priority', {
      id: queued.data.job.id,
      priority: 5,
    });
    assert.equal(moved.data.job.priority, 5);
  });

  it('lets only an admin deny an approval, as over the REST API, and no client approve one', async () => {
    const pending = await d.services.approvals.create({
      kind: 'git.push',
      summary: 'push to main',
      requestedBy: 'token:orchestrator',
    });
    for (const client of [operator, admin]) {
      const { tools } = await client.listTools();
      const names = new Set(tools.map(tool => tool.name));
      assert.equal(names.has('approval_deny'), client === admin);
      assert.equal(names.has('approval_decide'), false);
      const approving = await call(client, 'approval_decide', {
        ref: pending.ref,
        decision: 'approve',
      });
      assert.equal(approving.isError, true, 'no MCP tool approves');
      const sneaked = await call(client, 'approval_deny', {
        ref: pending.ref,
        decision: 'approve',
      });
      assert.equal(sneaked.isError, true, 'approval_deny takes no decision');
    }
    const stillPending = await d.services.approvals.get(pending.ref);
    assert.equal(stillPending.state, 'pending');

    const refused = await call(operator, 'approval_deny', { ref: pending.ref });
    assert.equal(refused.isError, true);
    assert.match(refused.text, /Tool approval_deny not found/);
    const untouched = await d.services.approvals.get(pending.ref);
    assert.equal(untouched.state, 'pending');
    const denied = await ok(admin, 'approval_deny', { ref: pending.ref });
    assert.equal(denied.data.approval.state, 'denied');
    assert.equal(denied.data.approval.decidedBy, 'token:admin');
    assert.equal(denied.data.approval.decidedVia, 'mcp');
    assert.match(denied.text, /, requested by token:orchestrator$/);

    const mine = await ok(admin, 'queue_clear', {});
    const self = await call(admin, 'approval_deny', { ref: mine.data.ref });
    assert.match(self.text, /withdraw it with approval_cancel/);
    await ok(admin, 'approval_cancel', { ref: mine.data.ref });
    const own = await ok(operator, 'queue_clear', {});
    const withdrawn = await ok(operator, 'approval_cancel', {
      ref: own.data.ref,
    });
    assert.equal(withdrawn.data.approval.state, 'cancelled');
  });

  it('lets an operator propose a change to a chat channel, with the old and the new values', async () => {
    const { approvals, settings } = d.services;
    const channel = {
      id: 'team',
      platform: 'discord',
      secrets: { botToken: 'MTA-plain' },
    };
    await settings.update('messaging', {
      channels: [channel, { id: 'ops', platform: 'whatsapp' }],
    });
    const saved = await settings.get('messaging');
    const input = { channel: 'team', dm: true, reason: 'Too noisy.' };
    const unchanged = await call(operator, 'propose_channel', input);
    assert.match(unchanged.text, /already/);
    const filed = await ok(operator, 'propose_channel', {
      ...input,
      label: 'Team',
      progress: false,
    });
    const { approval } = filed.data;
    assert.equal(approval.requestedBy, 'token:operator');
    assert.equal(approval.summary, 'Change channel team');
    assert.deepEqual(approval.detail.options[0].action, {
      type: 'connect_channel',
      platform: 'discord',
      channel: 'team',
      values: { label: 'Team', progress: false },
      current: { label: '', progress: true },
      reason: 'Too noisy.',
    });
    const kept = await settings.get('messaging');
    assert.deepEqual(kept.channels, saved.channels);
    const read = await ok(operator, 'approvals_pending', { ref: approval.ref });
    assert.match(read.text, /pending/);

    const off = { enabled: false, reason: 'Nobody reads it.' };
    const second = await call(operator, 'propose_channel', {
      ...off,
      channel: 'team',
    });
    assert.match(second.text, new RegExp(`E_CONFLICT.*${approval.ref}`));
    const other = await ok(operator, 'propose_channel', {
      ...off,
      channel: 'ops',
    });
    const { action } = other.data.approval.detail.options[0];
    assert.deepEqual(action.values, { enabled: false });
    assert.deepEqual(action.current, { enabled: true });
    await approvals.cancel(other.data.approval.ref, { by: 'test' });
    await approvals.cancel(approval.ref, { by: 'test' });
    await settings.update('messaging', { channels: [] });
  });

  it('posts, answers and closes requests', async () => {
    const posted = await ok(operator, 'post_request', {
      title: 'status?',
      text: 'what is running',
    });
    const listed = await ok(observer, 'list_requests', {});
    assert.ok(
      listed.data.requests.some(
        (/** @type {any} */ item) => item.id === posted.data.id
      )
    );
    const closed = await ok(operator, 'request_close', {
      id: posted.data.id,
    });
    assert.equal(closed.data.request.status, 'closed');
    assert.equal('accountRef' in closed.data.request, false);
  });

  it('drains a node, refuses to undrain it during an update, and confirms every capability change', async () => {
    const nodeId = d.daemon.ctx.nodeId;
    const node = await ok(observer, 'node_get', { node: nodeId });
    assert.equal(node.data.node.id, nodeId);
    assert.equal(node.data.update, null);

    const drained = await ok(operator, 'node_drain', { node: nodeId });
    assert.equal(drained.data.node.draining, true);
    await addRequest(d.services, {
      id: 'u1',
      nodeId,
      target: 'claude',
      version: '2.0.0',
      mode: 'now',
      requestedBy: 'cli',
      requestedAt: 1,
      drained: true,
      state: 'waiting',
    });
    const blocked = await call(operator, 'node_undrain', { node: nodeId });
    assert.match(blocked.text, /E_CONFLICT: an update of claude is pending/);
    await d.services.kv.delete('updates', `request:${nodeId}`);
    await d.services.kv.set('updates', 'rollout', {
      nodes: [{ id: nodeId, state: 'installing' }],
    });
    const rolling = await call(operator, 'node_undrain', { node: nodeId });
    assert.match(rolling.text, /E_CONFLICT: Cluster update in progress/);
    await d.services.kv.delete('updates', 'rollout');
    const back = await ok(operator, 'node_undrain', { node: nodeId });
    assert.equal(back.data.node.draining, false);

    // A system upgrade waiting for its approval has not drained the node.
    await ok(operator, 'node_drain', { node: nodeId });
    await addRequest(d.services, {
      id: 'u2',
      nodeId,
      target: 'system:packages',
      version: 'latest',
      mode: 'after-drain',
      requestedBy: 'cli',
      requestedAt: 1,
      drained: false,
      state: 'approval',
    });
    const waiting = await ok(operator, 'node_undrain', { node: nodeId });
    assert.equal(waiting.data.node.draining, false);
    await d.services.kv.delete('updates', `request:${nodeId}`);

    const asked = await ok(operator, 'node_set_capabilities', {
      node: nodeId,
      disable: ['files'],
    });
    assert.equal(asked.data.status, 'pending');
    const approval = await d.services.approvals.get(asked.data.ref);
    assert.match(approval.summary, /turn off files/);
    const widen = await call(operator, 'node_set_capabilities', {
      node: nodeId,
      enable: ['files'],
    });
    assert.equal(widen.isError, true);
    assert.match(
      widen.text,
      /E_FORBIDDEN: only an admin turns a capability on/
    );
    const nothing = await call(operator, 'node_set_capabilities', {
      node: nodeId,
    });
    assert.match(nothing.text, /E_INVALID/);
    const was = await d.services.nodes.get(nodeId);
    const adminAsked = await ok(admin, 'node_set_capabilities', {
      node: nodeId,
      enable: ['files'],
    });
    assert.equal(adminAsked.data.status, 'pending', 'an admin confirms too');
    const still = await d.services.nodes.get(nodeId);
    assert.deepEqual(still.capabilities, was.capabilities);
    const unknown = await call(observer, 'node_get', { node: 'nope' });
    assert.match(unknown.text, /E_NOT_FOUND/);
  });

  it('lists runner pools without their secrets, leaves starting them to admins, and confirms a stop', async () => {
    const pool = await d.services.runners.addPool({
      node: d.daemon.ctx.nodeId,
      kind: 'claude',
      name: 'pool',
      instances: 1,
      secret: 'environment-secret-value',
    });
    const listed = await ok(operator, 'runners_list', {});
    assert.equal(listed.data.pools[0].name, 'pool');
    assert.equal(JSON.stringify(listed.data).includes('secret'), false);
    const one = await ok(operator, 'runner_get', { pool: 'pool' });
    assert.equal(one.data.pool.slots.length, 1);

    for (const action of ['start', 'restart']) {
      const refused = await call(operator, 'runner_control', {
        pool: 'pool',
        action,
      });
      assert.equal(refused.isError, true, action);
      assert.match(refused.text, /only an admin starts or restarts runners/);
    }
    const stopped = await d.services.runners.getPool(pool.id);
    assert.equal(stopped.desired, 'stopped', 'an operator starts nothing');
    const started = await ok(admin, 'runner_control', {
      pool: 'pool',
      action: 'start',
    });
    assert.equal(started.data.pool.desired, 'running');
    const restart = await call(admin, 'runner_control', {
      pool: 'pool',
      action: 'restart',
      slot: 1,
    });
    assert.match(restart.text, /never restarted/);
    const stop = await ok(operator, 'runner_control', {
      pool: pool.id,
      action: 'stop',
    });
    assert.equal(stop.data.status, 'pending');
    const unchanged = await d.services.runners.getPool(pool.id);
    assert.equal(unchanged.desired, 'running');
  });

  it('reads orchestrators, accounts, limits, git, updates and, for admins, the audit log', async () => {
    const orchestrators = await ok(observer, 'orchestrators_list', {});
    assert.equal(orchestrators.data.orchestrators[0].id, 'main');
    await d.services.eventsLog.append('orchestrator.state', {
      subject: { kind: 'orchestrator', id: d.daemon.ctx.nodeId },
      data: {
        orchestratorId: 'main',
        state: 'idle',
        provider: 'grok',
        model: null,
        mode: 'headless',
      },
    });
    const moved = await ok(observer, 'orchestrators_list', {});
    const [main] = moved.data.orchestrators;
    assert.equal(main.provider, 'grok');
    assert.equal(main.insteadOf, 'claude');
    assert.equal(main.mode, 'headless');
    assert.match(moved.text, /grok in place of claude headless/);
    await d.services.accounts.create({
      provider: 'claude',
      label: 'work',
      authKind: 'api_key',
      secret: 'sk-ant-not-a-real-key-000000',
    });
    const accounts = await ok(observer, 'accounts_status', {});
    assert.equal(accounts.data.accounts[0].label, 'work');
    assert.equal(accounts.data.accounts[0].share, 100);
    assert.match(accounts.text, /enabled, 100% of automatic runs/);
    assert.equal(JSON.stringify(accounts.data).includes('sk-ant'), false);
    const limits = await ok(observer, 'usage_limits', {});
    assert.deepEqual(limits.data.limits, []);
    // Its token ran out, but the sign-in renews itself at the next use.
    await d.services.git.createAccount({
      label: 'renews',
      host: 'gitlab.example.test',
      hostType: 'gitlab',
      method: 'oauth',
      clientId: 'app',
      secret: JSON.stringify({ accessToken: 'old', refreshToken: 'next' }),
      expiresAt: 1,
    });
    const git = await ok(observer, 'git_overview', {});
    assert.equal(git.data.accounts[0].expiresAt, null);
    assert.deepEqual(git.data.projects[0].project, 'demo');
    const updates = await ok(observer, 'updates_status', {});
    assert.equal(updates.data.nodes[0].id, d.daemon.ctx.nodeId);
    const audit = await ok(admin, 'audit_list', { action: 'node.drain' });
    assert.equal(audit.data.entries[0].actor, 'token:operator');
  });

  it('records only structured data for a git host permission request', async () => {
    const project = await d.services.projects.create({
      name: 'grant-audit',
      sourceKind: 'git',
      source: 'https://gitlab.com/group/demo.git',
    });
    const opaque = 'OpaqueCredentialEmbeddedInReason';
    const account = await d.services.git.createAccount(
      {
        label: 'grant-audit',
        host: 'gitlab.com',
        hostType: 'gitlab',
        method: 'token',
        isDefault: true,
        secret: opaque,
      },
      {
        baseUrl: 'https://gitlab.com',
        auth: 'pat',
        selection: {},
        needs: {},
        requestedAt: null,
        inspection: {
          login: 'bot',
          grants: [],
          scopes: null,
          expiresAt: null,
          verifiedAt: 1,
          repositories: null,
          organizations: null,
        },
      }
    );
    await ok(admin, 'request_permission', {
      project: project.id,
      capability: 'pulls',
      access: 'write',
      reason: `Please grant permission to ${opaque}`,
    });
    const audit = await d.services.audit.list({
      action: 'git.account.permission-request',
    });
    assert.equal(audit[0]?.target, account.id);
    assert.deepEqual(audit[0]?.data, {
      project: project.id,
      capability: 'pulls',
      access: 'write',
      client: { name: 'node' },
    });
    await d.services.projects.remove(project.id);
    await d.services.git.removeAccount(account.id);
  });

  it('confirms chat schedule changes without exposing channels', async () => {
    const input = {
      patch: { notifications: { defaults: { finished: '45m' } } },
    };
    const refused = await call(operator, 'notification_settings', input);
    assert.equal(refused.isError, true);
    const asked = await ok(admin, 'notification_settings', input);
    assert.equal(asked.data.status, 'pending');
    await approve(d, asked.data.ref);
    const changed = await ok(admin, 'notification_settings', {
      ...input,
      approval_ref: asked.data.ref,
    });
    assert.deepEqual(
      changed.data.value.notifications,
      input.patch.notifications
    );
    assert.equal(changed.data.value.channels, undefined);
  });

  it('confirms policy changes for the admin and refuses operators', async () => {
    const input = { project: 'demo', set: { retentionDays: 27 } };
    const refused = await call(operator, 'git_policy', input);
    assert.equal(refused.isError, true);
    const asked = await ok(admin, 'git_policy', input);
    assert.equal(asked.data.status, 'pending');
    await approve(d, asked.data.ref);
    const changed = await ok(admin, 'git_policy', {
      ...input,
      approval_ref: asked.data.ref,
    });
    assert.equal(changed.data.policy.retentionDays, 27);
    const [entry] = await d.services.audit.list({
      action: 'git.policy.update',
    });
    assert.deepEqual(entry?.data, {
      fields: ['retentionDays'],
      client: { name: 'node' },
    });
    const defaults = await ok(admin, 'git_policy', {});
    assert.equal(defaults.data.policy.retentionDays, 2);
  });

  it('gives people the live status and nodes as resources, and two prompts', async () => {
    const prompts = await operator.listPrompts();
    assert.deepEqual(prompts.prompts.map(prompt => prompt.name).toSorted(), [
      'pending_approvals',
      'triage_queue',
    ]);
    const triage = await operator.getPrompt({
      name: 'triage_queue',
      arguments: { project: 'demo' },
    });
    const text = /** @type {any} */ (triage.messages[0]).content.text;
    assert.match(text, /for project demo/);
    assert.match(text, /Act only after I agree/);
    const watching = await observer.getPrompt({ name: 'pending_approvals' });
    assert.match(
      /** @type {any} */ (watching.messages[0]).content.text,
      /read-only/
    );
    for (const [client, denies] of /** @type {const} */ ([
      [operator, false],
      [admin, true],
    ])) {
      const deciding = await client.getPrompt({ name: 'pending_approvals' });
      const closing = /** @type {any} */ (deciding.messages[0]).content.text;
      assert.equal(closing.includes('approval_deny'), denies);
    }

    const status = await observer.readResource({ uri: 'vespiary://status' });
    assert.match(JSON.stringify(status.contents), /Orchestrator/i);
    const nodes = await observer.readResource({ uri: 'vespiary://nodes' });
    const view = JSON.parse(/** @type {any} */ (nodes.contents[0]).text);
    assert.equal(view.nodes[0].id, d.daemon.ctx.nodeId);
  });
});
