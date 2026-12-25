import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { landingDecision } from '#git/queue/landing-decision.mjs';
import { readLane, saveLane } from '#git/queue/state.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { call, connect, ok } from '#test/mcp-client.mjs';

import { createMcpModule } from '../index.mjs';

/** @import { Client } from '@modelcontextprotocol/sdk/client/index.js' */
/** @import { TestDaemon } from '#test/types.d.ts' */

describe('MCP approval_cancel: who may withdraw an approval', () => {
  /** @type {TestDaemon} */
  let d;
  /** @type {Record<string, string>} */
  const tokens = {};
  /** @type {Client} */
  let operator;
  /** @type {Client} */
  let admin;

  before(async () => {
    d = await startTestDaemon({ modules: [createMcpModule()] });
    for (const role of /** @type {const} */ (['operator', 'admin'])) {
      const created = await d.services.tokens.create({ label: role, role });
      tokens[role] = created.token;
    }
    operator = await connect(d.url, tokens.operator);
    admin = await connect(d.url, tokens.admin);
  });

  after(async () => {
    await operator.close();
    await admin.close();
    await d.stop();
  });

  /**
   * A landing request of the merge queue for a tested candidate.
   *
   * @returns {Promise<string>} Its ref
   */
  const landingRequest = async () => {
    const { ctx } = d.daemon;
    const project = await d.services.projects.create({
      name: 'landing',
      sourceKind: 'git',
      source: 'https://example.test/owner/landing.git',
      defaultBranch: 'main',
      pushBranches: true,
      providerOverrides: { mergeQueue: { enabled: true } },
    });
    const job = await d.services.queue.enqueue(
      { project: project.id, title: 'Tested work', prompt: 'Implement it.' },
      { by: 'author' }
    );
    const old = await readLane(ctx, project);
    /** @type {import('#git/queue/merge.mjs').Entry} */
    const entry = {
      id: job.id,
      head: 'a'.repeat(40),
      candidate: 'b'.repeat(40),
      base: 'c'.repeat(40),
      checkedHead: 'b'.repeat(40),
      checkedBase: 'c'.repeat(40),
      reviewedAt: ctx.clock.now(),
      review: 'review',
      priority: 0,
      depends: [],
      state: 'needs decision',
      requester: 'author',
      author: 'author',
    };
    const lane = { ...old, entries: [entry] };
    await landingDecision(ctx, lane, entry);
    await saveLane(ctx, old, lane);
    assert.ok(entry.decisionRef);
    return entry.decisionRef;
  };

  /**
   * The same withdrawal over the REST API.
   *
   * @param {string} token - The caller's token
   * @param {string} ref - The approval
   * @returns {Promise<number>} The status
   */
  const overHttp = async (token, ref) => {
    const response = await fetch(`${d.url}/api/v1/approvals/${ref}/cancel`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
    });
    return response.status;
  };

  it('refuses an operator the approvals of others, as the REST API does', async t => {
    const { approvals } = d.services;
    const escalation = await approvals.create(
      {
        kind: 'review-cap',
        summary: 'The review reached its round limit',
        requestedBy: 'review-autopilot',
      },
      { system: true }
    );
    const confirmation = await ok(admin, 'queue_clear', {});
    const gate = await approvals.create({
      kind: 'gate',
      summary: 'git push --force origin main',
      requestedBy: 'token:agent',
    });
    const landing = await landingRequest();
    const cases = {
      'review-cap': escalation.ref,
      'mcp.confirm': confirmation.data.ref,
      gate: gate.ref,
      landing,
    };

    for (const [name, ref] of Object.entries(cases)) {
      await t.test(name, async () => {
        const status = await overHttp(tokens.operator, ref);
        assert.equal(status, 403, 'over the REST API');
        const refused = await call(operator, 'approval_cancel', { ref });
        assert.equal(refused.isError, true, 'over MCP');
        assert.match(refused.text, /requested by someone else/);
        const kept = await approvals.get(ref);
        assert.equal(kept.state, 'pending');
      });
    }

    const audited = await d.services.audit.list({ action: 'approval.cancel' });
    assert.deepEqual(audited, []);

    for (const [name, ref] of Object.entries(cases)) {
      const pending = await approvals.get(ref);
      if (pending.state === 'pending') {
        const withdrawn = await ok(admin, 'approval_cancel', { ref });
        assert.equal(withdrawn.data.approval.state, 'cancelled', name);
        assert.equal(withdrawn.data.approval.decidedBy, 'token:admin', name);
      }
    }
  });

  it('lets an operator withdraw the approval it asked for', async () => {
    const own = await ok(operator, 'queue_clear', {});
    const asked = await d.services.approvals.get(own.data.ref);
    assert.equal(asked.requestedBy, 'token:operator');
    const withdrawn = await ok(operator, 'approval_cancel', {
      ref: own.data.ref,
    });
    assert.equal(withdrawn.data.approval.state, 'cancelled');
    const again = await call(operator, 'queue_clear', {
      approval_ref: own.data.ref,
    });
    assert.match(again.text, /was cancelled; nothing was done/);
  });
});
