import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { openStore } from '#store/index.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { call, connect, ok } from '#test/mcp-client.mjs';

import { createMcpModule } from '../index.mjs';
import { askedByCaller } from '../tools/gate.mjs';

/** @import { Client } from '@modelcontextprotocol/sdk/client/index.js' */
/** @import { Approval } from '#services/types.d.ts' */
/** @import { TestDaemon } from '#test/types.d.ts' */
/** @import { ToolCall } from '../types.d.ts' */

describe('MCP approvals: whose request it is goes by the stored id, not the label', () => {
  /** @type {TestDaemon} */
  let d;
  /** @type {Client[]} */
  const clients = [];

  /**
   * A client of a new token.
   *
   * @param {'operator' | 'admin'} role - Its role
   * @param {string} label - Its label, which other tokens may share
   * @returns {Promise<Client>} The connected client
   */
  const clientOf = async (role, label) => {
    const created = await d.services.tokens.create({ label, role });
    const client = await connect(d.url, created.token);
    clients.push(client);
    return client;
  };

  /**
   * @param {string} ref - The approval
   * @returns {Promise<string>} Its state
   */
  const stateOf = async ref => {
    const approval = await d.services.approvals.get(ref);
    return approval.state;
  };

  /**
   * @param {string} ref - The approval an owner says yes to
   * @returns {Promise<unknown>} The decision
   */
  const approve = ref =>
    d.services.approvals.decide(ref, {
      approve: true,
      by: 'alice',
      via: 'socket',
      roles: ['owner'],
    });

  before(async () => {
    d = await startTestDaemon({ modules: [createMcpModule()] });
  });

  after(async () => {
    for (const client of clients) {
      await client.close();
    }
    await d.stop();
  });

  it('refuses a second operator token of one label the request of the first', async () => {
    const first = await clientOf('operator', 'shared');
    const second = await clientOf('operator', 'shared');
    const asked = await ok(first, 'queue_clear', {});
    const { ref } = asked.data;
    const stored = await d.services.approvals.get(ref);
    assert.equal(stored.requestedBy, 'token:shared');

    const refused = await call(second, 'approval_cancel', { ref });
    assert.equal(refused.isError, true);
    assert.match(refused.text, /requested by someone else/);
    const kept = await stateOf(ref);
    assert.equal(kept, 'pending');

    const withdrawn = await ok(first, 'approval_cancel', { ref });
    assert.equal(withdrawn.data.approval.state, 'cancelled');
  });

  it('runs a confirmed operation only for the token that asked for it', async () => {
    const first = await clientOf('operator', 'gated');
    const second = await clientOf('operator', 'gated');
    const asked = await ok(first, 'queue_clear', {});
    const { ref } = asked.data;
    await approve(ref);

    const refused = await call(second, 'queue_clear', { approval_ref: ref });
    assert.equal(refused.isError, true);
    assert.match(refused.text, /was requested by someone else/);

    const done = await call(first, 'queue_clear', { approval_ref: ref });
    assert.equal(done.isError, false, done.text);
    assert.doesNotMatch(done.text, /pending|nothing was done/);
  });

  it('refuses an operator token labelled like the orchestrator what the orchestrator asked', async () => {
    const { approvals, tokens } = d.services;
    const orchestrator = await tokens.create({
      label: 'orchestrator',
      role: 'orchestrator',
    });
    const lookalike = await clientOf('operator', 'orchestrator');
    const byToken = await approvals.create({
      kind: 'git.push',
      summary: 'Push the release branch',
      requestedBy: 'token:orchestrator',
      requesterId: orchestrator.id,
    });
    const byName = await approvals.create({
      kind: 'git.push',
      summary: 'Push the release tag',
      requestedBy: 'token:orchestrator',
    });

    for (const { ref } of [byToken, byName]) {
      const refused = await call(lookalike, 'approval_cancel', { ref });
      assert.equal(refused.isError, true);
      assert.match(refused.text, /requested by someone else/);
      const kept = await stateOf(ref);
      assert.equal(kept, 'pending');
    }
  });

  it('refuses anyone below admin an approval stored without the id of who asked', async () => {
    const approval = /** @type {Approval} */ ({
      id: 'apr_old',
      requestedBy: 'token:old',
    });
    /**
     * @param {string} role - The caller's role
     * @param {string} actor - Its name
     * @returns {Promise<boolean>} Whether the old approval counts as its own
     */
    const own = (role, actor) =>
      askedByCaller(
        /** @type {ToolCall} */ (
          /** @type {unknown} */ ({
            auth: { role, actor, principal: 'tok_1', via: 'token' },
            services: { approvals: { askedBy: async () => null } },
          })
        ),
        approval
      );

    const answers = await Promise.all([
      own('operator', 'token:old'),
      own('orchestrator', 'token:old'),
      own('admin', 'token:other'),
      own('admin', 'token:old'),
    ]);
    assert.deepEqual(answers, [false, false, false, true]);
  });

  it("treats an approval from before the id was stored as nobody's below admin, end to end", async () => {
    const operator = await clientOf('operator', 'old');
    const admin = await clientOf('admin', 'old');
    const other = await clientOf('admin', 'new');
    const asked = await ok(operator, 'queue_clear', {});
    const { ref } = asked.data;
    const older = openStore({ driver: 'sqlite', path: d.daemon.ctx.paths.db });
    try {
      await older.run(
        'UPDATE approvals SET requester_id = NULL WHERE ref = ?',
        [ref]
      );
    } finally {
      await older.close();
    }
    await approve(ref);

    const spent = await call(operator, 'queue_clear', { approval_ref: ref });
    assert.equal(spent.isError, true);
    assert.match(spent.text, /was requested by someone else/);
    const borrowed = await call(other, 'queue_clear', { approval_ref: ref });
    assert.equal(borrowed.isError, true);
    assert.match(borrowed.text, /was requested by someone else/);
    const named = await call(admin, 'queue_clear', { approval_ref: ref });
    assert.equal(named.isError, false, named.text);
  });

  it('lets a second admin token of one label deny, and sends the one that asked to approval_cancel', async () => {
    const first = await clientOf('admin', 'ops');
    const second = await clientOf('admin', 'ops');
    const asked = await ok(first, 'queue_clear', {});
    const { ref } = asked.data;

    const own = await call(first, 'approval_deny', { ref });
    assert.equal(own.isError, true);
    assert.match(own.text, /withdraw it with approval_cancel/);
    const kept = await stateOf(ref);
    assert.equal(kept, 'pending');

    const denied = await ok(second, 'approval_deny', { ref });
    assert.equal(denied.data.approval.state, 'denied');
  });
});
