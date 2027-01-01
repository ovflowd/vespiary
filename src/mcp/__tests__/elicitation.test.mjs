import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { allowToken } from '#test/allow-token.mjs';
import { approve, startTestDaemon } from '#test/daemon.mjs';
import { call, connect, ok } from '#test/mcp-client.mjs';
import { createProject } from '#test/services.mjs';
import { withStore } from '#test/sessions.mjs';

import { SESSION_SWEEP_MS } from '../constants.mjs';
import { createMcpModule } from '../index.mjs';
import { createSessions } from '../sessions.mjs';

/** @import { Client } from '@modelcontextprotocol/sdk/client/index.js' */
/** @import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js' */
/** @import { ElicitResult } from '@modelcontextprotocol/sdk/types.js' */
/** @import { McpSession } from '../types.d.ts' */
/** @import { TestDaemon } from '#test/types.d.ts' */

/**
 * The session id a client holds, if the server gave it one.
 *
 * @param {Client} client - The client
 * @returns {string | undefined} The session id
 */
const sessionOf = client =>
  /** @type {StreamableHTTPClientTransport} */ (client.transport).sessionId;

/**
 * A session record that notes when it is closed.
 *
 * @param {string[]} closed - Where closed ids go
 * @param {string} id - Its id
 * @param {number} lastSeen - When it was last used
 * @param {string} [owner] - Whose it is
 * @returns {McpSession} The session
 */
const fakeSession = (closed, id, lastSeen, owner = 'o') => ({
  id,
  owner,
  role: 'operator',
  client: null,
  lastSeen,
  handle: async () => {},
  close: async () => {
    closed.push(id);
  },
});

/**
 * A tool as a client lists it.
 *
 * @param {Client} client - The client
 * @param {string} name - The tool
 * @returns {Promise<any>} Its listing
 */
const listed = async (client, name) => {
  const { tools } = await client.listTools();

  return tools.find(tool => tool.name === name);
};

describe('MCP confirmations through elicitation', () => {
  /** @type {TestDaemon} */
  let d;
  /** @type {Record<string, string>} */
  const tokens = {};
  /** @type {ElicitResult} */
  let answer = { action: 'accept', content: { confirm: true } };
  /** @type {string[]} */
  const asked = [];
  /** @type {(() => Promise<void>) | undefined} */
  let meanwhile;
  /** @type {Client[]} */
  const clients = [];

  /**
   * A client that answers confirmations with `answer`.
   *
   * @param {string} role - The token's role
   * @returns {Promise<Client>} The client
   */
  const person = async role => {
    const client = await connect(d.url, tokens[role], {
      name: 'Test Desktop',
      elicit: async message => {
        asked.push(message);
        await meanwhile?.();

        return answer;
      },
    });
    clients.push(client);

    return client;
  };

  /**
   * A queued job of the demo project.
   *
   * @param {string} title - Its title
   * @returns {Promise<string>} Its id
   */
  const queued = async title => {
    const job = await d.services.queue.enqueue(
      { project: 'demo', title, prompt: 'p' },
      { by: 'test' }
    );

    return job.id;
  };

  before(async () => {
    d = await startTestDaemon({ modules: [createMcpModule()] });
    await createProject(d.services, 'demo');
    for (const role of ['operator', 'admin', 'orchestrator', 'observer']) {
      const created = await d.services.tokens.create({
        label: role,
        role: /** @type {any} */ (role),
      });
      // As once its person allowed it here: the token guard would hold the
      // first sensitive action of the full-power one.
      await withStore(d, store => allowToken(store, created.id));
      tokens[role] = created.token;
    }
  });

  after(async () => {
    for (const client of clients) {
      await client.close();
    }
    await d.stop();
  });

  it('keeps a project setting changed while the person is asked', async () => {
    const admin = await person('admin');
    answer = { action: 'accept', content: { confirm: true } };
    meanwhile = async () => {
      const { providerOverrides } = await d.services.projects.get('demo');
      await d.services.projects.update('demo', {
        providerOverrides: {
          ...providerOverrides,
          mergeQueue: { queueReviewedWork: false },
        },
      });
    };
    await ok(admin, 'git_policy', {
      project: 'demo',
      set: { retentionDays: 27 },
    });
    meanwhile = undefined;
    const changed = await d.services.projects.get('demo');
    const overrides = /** @type {any} */ (changed.providerOverrides);
    assert.equal(overrides.gitPolicy?.retentionDays, 27);
    assert.equal(overrides.mergeQueue?.queueReviewedWork, false);
  });

  it('does not send back merge queue overrides that changed meanwhile', async () => {
    const admin = await person('admin');
    answer = { action: 'accept', content: { confirm: true } };
    const { projects } = d.services;
    const { update } = projects;
    let waiting = true;
    projects.update = async (id, patch, options) => {
      if (waiting) {
        waiting = false;
        await update(id, {
          providerOverrides: { gitPolicy: { retentionDays: 9 } },
        });
      }
      return update(id, patch, options);
    };
    try {
      const refused = await call(admin, 'merge_queue_settings', {
        project: 'demo',
        patch: { maxRetries: 4 },
      });
      assert.equal(refused.isError, true);
    } finally {
      projects.update = update;
    }
    const changed = await projects.get('demo');
    const overrides = /** @type {any} */ (changed.providerOverrides);
    assert.equal(overrides.gitPolicy?.retentionDays, 9);
    assert.equal(overrides.mergeQueue?.maxRetries, undefined);
  });

  it('asks the person before cancelling, and audits the answer with the client', async () => {
    const operator = await person('operator');
    assert.ok(sessionOf(operator), 'a client that can confirm gets a session');

    answer = { action: 'accept', content: { confirm: true } };
    const first = await queued('cancel me');
    const done = await ok(operator, 'queue_cancel', { id: first });
    assert.equal(done.data.job.state, 'cancelled');
    assert.match(asked.at(-1) ?? '', /Vespiary: Cancel job .*cancel me/);

    answer = { action: 'decline' };
    const second = await queued('keep me');
    const kept = await ok(operator, 'queue_cancel', { id: second });
    assert.equal(kept.data.status, 'declined');
    const waiting = await d.services.jobs.get(second);
    assert.equal(waiting.state, 'queued');

    answer = { action: 'accept', content: { confirm: false } };
    const unticked = await ok(operator, 'queue_cancel', { id: second });
    assert.equal(unticked.data.status, 'declined');

    const accepted = await d.services.audit.list({
      action: 'mcp.confirm.accepted',
    });
    assert.deepEqual(accepted[0]?.data.client, {
      name: 'Test Desktop',
      version: '1.0.0',
    });
    const declined = await d.services.audit.list({
      action: 'mcp.confirm.declined',
    });
    assert.equal(declined.length, 2);
    const sessions = await d.services.audit.list({ action: 'mcp.session' });
    assert.equal(sessions[0]?.target, sessionOf(operator));
    // A token holds its id, and two can have the same label.
    assert.match(
      tokens.operator ?? '',
      new RegExp(`_${sessions[0]?.tokenId}_`)
    );
    const [cancelled] = await d.services.audit.list({ action: 'job.cancel' });
    assert.ok(cancelled);
    assert.equal(
      /** @type {any} */ (cancelled.data).client.name,
      'Test Desktop'
    );
  });

  it('never approves over MCP, even for an admin client that would tick the box, and denies without asking', async () => {
    const operator = await person('operator');
    const admin = await person('admin');
    answer = { action: 'accept', content: { confirm: true } };
    const count = asked.length;
    const agents = await d.services.approvals.create({
      kind: 'git.push',
      summary: 'push the release branch',
      requestedBy: 'token:orchestrator',
    });
    const gate = await d.services.approvals.create({
      kind: 'gate',
      summary: 'git push --force origin main',
      requestedBy: 'token:agent',
    });
    const own = await d.services.approvals.create(
      { kind: 'runner.job', summary: 'Vespiary asks', requestedBy: 'x' },
      { system: true }
    );

    for (const client of [operator, admin]) {
      for (const approval of [agents, gate, own]) {
        const refused = await call(client, 'approval_decide', {
          ref: approval.ref,
          decision: 'approve',
        });
        assert.equal(
          refused.isError,
          true,
          "a ticked box is only the client's word"
        );
      }
    }
    const tool = await listed(admin, 'approval_deny');
    assert.deepEqual(Object.keys(tool.inputSchema.properties), ['ref']);
    assert.equal(asked.length, count, 'nobody is even asked');
    for (const approval of [agents, gate, own]) {
      const unchanged = await d.services.approvals.get(approval.ref);
      assert.equal(unchanged.state, 'pending', approval.kind);
    }

    const denied = await ok(admin, 'approval_deny', { ref: agents.ref });
    assert.equal(denied.data.approval.state, 'denied');
    const refused = await call(operator, 'approval_deny', { ref: own.ref });
    assert.equal(refused.isError, true, 'as over the REST API');
    const ownDenied = await ok(admin, 'approval_deny', { ref: own.ref });
    assert.equal(ownDenied.data.approval.state, 'denied');
    assert.equal(asked.length, count, 'a denial needs no confirmation');
    await d.services.approvals.cancel(gate.ref, { by: 'test' });
  });

  it('clears the queue for an admin once confirmed, without an approval', async () => {
    const admin = await person('admin');
    await queued('a');
    answer = { action: 'accept', content: { confirm: true } };
    const cleared = await ok(admin, 'queue_clear', {});
    assert.equal(cleared.data.status, 'cleared');
    const pending = await d.services.approvals.pending();
    assert.equal(pending.length, 0);
  });

  for (const role of ['admin', 'orchestrator']) {
    it(`clears only the confirmed project when its name is another id (${role})`, async () => {
      const client = await person(role);
      const a = await createProject(d.services, role);
      const b = await createProject(d.services, a.id);
      const actor = { by: 'test' };
      for (const project of [a.id, a.id, b.id]) {
        await d.services.queue.enqueue(
          { project, title: 'collision', prompt: 'p' },
          actor
        );
      }
      const args = { project: b.id };
      const first = await ok(client, 'queue_clear', args);
      if (role === 'admin') {
        assert.match(asked.at(-1) ?? '', /cancel 1 queued/);
        assert.ok(asked.at(-1)?.includes(b.id));
        assert.equal(first.data.cancelled, 1);
      } else {
        const ref = first.data.ref;
        const approval = await d.services.approvals.get(ref);
        assert.equal(approval.detail.projectId, b.id);
        assert.equal(approval.detail.count, 1);
        await approve(d, ref);
        const cleared = await ok(client, 'queue_clear', {
          ...args,
          approval_ref: ref,
        });
        assert.equal(cleared.data.cancelled, 1);
      }
      const untouched = await d.services.queue.list({ project: a.id });
      const cleared = await d.services.queue.list({ project: b.id });
      assert.equal(untouched.length, 2);
      assert.equal(cleared.length, 0);
      await d.services.queue.clear({ project: a.id }, actor);
    });
  }

  it('refuses a replacement job even when the approved count is unchanged', async () => {
    const client = await person('orchestrator');
    const id = await queued('original');
    const args = { project: 'demo' };
    const { data } = await ok(client, 'queue_clear', args);
    await approve(d, data.ref);
    await d.services.queue.cancel(id, { by: 'test' });
    const replacement = await queued('replacement');
    const refused = await call(client, 'queue_clear', {
      ...args,
      approval_ref: data.ref,
    });
    assert.match(refused.text, /E_CONFLICT/);
    const kept = await d.services.jobs.get(replacement);
    assert.equal(kept.state, 'queued');
    await d.services.queue.clear(args, { by: 'test' });
  });

  it("keeps Vespiary's agents and observers stateless, and the orchestrator's cancel immediate", async () => {
    const orchestrator = await person('orchestrator');
    const observer = await person('observer');
    assert.equal(sessionOf(orchestrator), undefined);
    assert.equal(sessionOf(observer), undefined);
    const count = asked.length;
    const job = await queued('orchestrator cancels');
    const done = await ok(orchestrator, 'queue_cancel', { id: job });
    assert.equal(done.data.job.state, 'cancelled');
    assert.equal(asked.length, count, 'the orchestrator is never asked');

    const agentCancel = await listed(orchestrator, 'queue_cancel');
    assert.deepEqual(Object.keys(agentCancel.inputSchema.properties), [
      'id',
      'reason',
    ]);
    assert.doesNotMatch(agentCancel.description, /approval_ref|confirm/);
    const agentClear = await listed(orchestrator, 'queue_clear');
    assert.match(
      agentClear.description,
      /^Cancel every .* For the orchestrator/
    );
    const operator = await person('operator');
    const personCancel = await listed(operator, 'queue_cancel');
    assert.ok('approval_ref' in personCancel.inputSchema.properties);
    assert.match(personCancel.description, /The person confirms first/);
  });

  it('keeps a session to the caller that opened it, and ends it on DELETE', async () => {
    const operator = await person('operator');
    const id = /** @type {string} */ (sessionOf(operator));
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/list',
    });
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-session-id': id,
      'mcp-protocol-version': '2025-11-25',
    };
    const stolen = await d.httpFetch('/mcp', {
      method: 'POST',
      token: tokens.admin,
      headers,
      body,
    });
    assert.equal(stolen.status, 404, "another caller's session is not found");
    const unknown = await d.httpFetch('/mcp', {
      method: 'POST',
      token: tokens.operator,
      headers: { ...headers, 'mcp-session-id': 'nope' },
      body,
    });
    assert.equal(unknown.status, 404);

    const ended = await d.httpFetch('/mcp', {
      method: 'DELETE',
      token: tokens.operator,
      headers: {
        'mcp-session-id': id,
        'mcp-protocol-version': '2025-11-25',
      },
    });
    assert.equal(ended.status, 200);
    const gone = await call(operator, 'get_status').catch(error => error);
    assert.match(String(gone), /404|not on this node/);
    const noSession = await d.httpFetch('/mcp', {
      method: 'DELETE',
      token: tokens.operator,
    });
    assert.equal(noSession.status, 405);
  });

  it('ends idle sessions and the least recently used one when full', async () => {
    const sessions = createSessions({ max: 2, idleMs: 1000 });
    /** @type {string[]} */
    const closed = [];
    sessions.add(fakeSession(closed, 'old', 0));
    sessions.add(fakeSession(closed, 'newer', 1500));
    sessions.add(fakeSession(closed, 'newest', 1800));
    await sessions.sweep(2000, 'o');
    assert.deepEqual(closed, ['old', 'newer']);
    assert.equal(sessions.size(), 1);
    sessions.remove('newest');
    assert.equal(sessions.get('newest'), undefined);
    sessions.add(fakeSession(closed, 'last', 2000));
    await sessions.closeAll();
    assert.deepEqual(closed, ['old', 'newer', 'last']);
  });

  it("caps one owner's sessions, so a client opening them in a loop ends only its own", async () => {
    const sessions = createSessions({ max: 5, perOwner: 2, idleMs: 60_000 });
    /** @type {string[]} */
    const closed = [];
    sessions.add(fakeSession(closed, 'theirs', 0, 'someone'));
    sessions.add(fakeSession(closed, 'loop-1', 10, 'loop'));
    sessions.add(fakeSession(closed, 'loop-2', 20, 'loop'));
    await sessions.sweep(30, 'loop');
    assert.deepEqual(closed, ['loop-1'], 'its own oldest makes room');
    sessions.add(fakeSession(closed, 'loop-3', 30, 'loop'));
    sessions.add(fakeSession(closed, 'third', 40, 'third'));
    sessions.add(fakeSession(closed, 'fourth', 50, 'fourth'));
    await sessions.sweep(60, 'fifth');
    assert.deepEqual(
      closed,
      ['loop-1', 'loop-2'],
      'a full node ends the oldest of whoever holds the most'
    );
    assert.ok(sessions.get('theirs'), 'the oldest session of another stays');
    await sessions.closeAll();
  });

  it('ends idle sessions every minute while the module runs, not only when one opens', async t => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const sessions = createSessions({ idleMs: 1000 });
    /** @type {string[]} */
    const closed = [];
    sessions.add(fakeSession(closed, 'idle', 0));
    sessions.add(fakeSession(closed, 'busy', 4500));
    const module = createMcpModule({ sessions });
    await module.start?.({ ...d.daemon.ctx, clock: { now: () => 5000 } });
    t.mock.timers.tick(SESSION_SWEEP_MS);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(closed, ['idle']);
    await module.stop?.();
    assert.deepEqual(closed, ['idle', 'busy']);
  });
});
