import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { landingDecision } from '#git/queue/landing-decision.mjs';
import { readLane } from '#git/queue/state.mjs';
import { approve, startTestDaemon } from '#test/daemon.mjs';
import { call, connect, ok } from '#test/mcp-client.mjs';
import { waitUntil } from '#test/wait.mjs';

import { createMcpModule } from '../index.mjs';
import { landingCase } from './landing-case.mjs';
/** @import { Approval } from '#services/types.d.ts' */
/** @import { TestDaemon } from '#test/types.d.ts' */
import { setupMcp } from './mcp-helpers.mjs';

describe('MCP server', () => {
  /** @type {TestDaemon} */
  let d;
  const { clients } = setupMcp(daemon => {
    d = daemon;
  });

  it('files and attaches a fresh landing approval after Keep parked', async () => {
    await using isolated = await startTestDaemon({
      modules: [createMcpModule()],
    });
    await using cleanup = new AsyncDisposableStack();
    const { approvals } = isolated.services;
    const ctx = isolated.daemon.ctx;
    const token = await isolated.services.tokens.create({
      label: 'landing test',
      role: 'orchestrator',
    });
    const client = await connect(isolated.url, token.token);
    cleanup.defer(() => client.close());
    const { decisionRef, job, project, sha } = await landingCase(
      ctx,
      'landing-followup'
    );
    await approvals.decide(decisionRef, {
      roles: ['owner'],
      by: 'Owner',
      via: 'web',
      approve: true,
      option: 'Keep parked',
    });
    const input = {
      title: 'Reconsider landing',
      context: 'The same tested candidate is ready.',
      work_ref: job.id,
      options: [
        {
          label: 'Land',
          consequence: 'Authorize this candidate.',
          action: { type: 'land', workItem: job.id, sha },
        },
        { label: 'Keep parked', consequence: 'Wait for another decision.' },
      ],
    };
    const filed = await ok(client, 'decision_request', input);
    const { approval } = filed.data;
    assert.equal(approval.state, 'pending');
    assert.notEqual(approval.ref, decisionRef);
    const repeated = await ok(client, 'decision_request', input);
    assert.equal(repeated.data.approval.ref, approval.ref);
    const attached = await readLane(ctx, project);
    assert.equal(attached.entries[0]?.decisionRef, approval.ref);
    const owner = await isolated.services.people.create({
      name: 'Owner',
      roles: ['owner'],
    });
    await approvals.decide(approval.ref, {
      roles: ['owner'],
      by: `person:${owner.id}`,
      via: 'web',
      approve: true,
      option: 'Land',
      passkeyConfirmed: true,
    });
    const next = attached.entries[0];
    assert.ok(next);
    await landingDecision(ctx, attached, next);
    assert.equal(next.approvedHead, sha);
  });

  it('asks humans for approval and returns the decision when waiting', async () => {
    const waiting = call(clients.agent, 'request_approval', {
      kind: 'git.push',
      summary: 'Force push feature/x',
      wait_sec: 10,
    });
    /** @type {Approval[]} */
    let pending = [];
    await waitUntil(
      async () => {
        pending = await d.services.approvals.pending();
        return pending.length > 0;
      },
      { what: 'the approval request' }
    );
    const listed = await ok(clients.observer, 'approvals_pending');
    assert.match(listed.text, /Force push feature\/x/);
    const older = await ok(clients.observer, 'approvals_pending', {
      fromExpiry: pending[0].expiresAt,
      before: pending[0].id,
      limit: 1,
    });
    assert.deepEqual(older.data.approvals, []);
    await approve(d, pending[0].ref);
    const decided = await waiting;
    assert.equal(decided.isError, false);
    assert.equal(decided.data.approval.state, 'approved');
    assert.match(decided.text, /was approved by owner/);
  });

  it('needs an approval, used once, before the orchestrator may clear the queue', async () => {
    await d.services.queue.enqueue(
      { project: 'demo', title: 'a', prompt: 'p' },
      { by: 'test' }
    );
    await d.services.queue.enqueue(
      { project: 'demo', title: 'b', prompt: 'p' },
      { by: 'test' }
    );
    const asked = await ok(clients.orchestrator, 'queue_clear', {
      project: 'demo',
    });
    assert.equal(asked.data.status, 'pending');
    const ref = asked.data.ref;
    const approval = await d.services.approvals.get(ref);
    assert.match(approval.summary, /cancel 2 queued job\(s\) of project demo/);

    const early = await ok(clients.orchestrator, 'queue_clear', {
      project: 'demo',
      approval_ref: ref,
    });
    assert.equal(early.data.status, 'pending');
    const mismatch = await call(clients.orchestrator, 'queue_clear', {
      approval_ref: ref,
    });
    assert.match(mismatch.text, /E_FORBIDDEN: .*different project/);

    await approve(d, ref);
    const cleared = await ok(clients.orchestrator, 'queue_clear', {
      project: 'demo',
      approval_ref: ref,
    });
    assert.equal(cleared.data.cancelled, 2);
    const reused = await call(clients.orchestrator, 'queue_clear', {
      project: 'demo',
      approval_ref: ref,
    });
    assert.match(reused.text, /E_CONFLICT: approval .* already used/);

    await d.services.queue.enqueue(
      { project: 'demo', title: 'c', prompt: 'p' },
      { by: 'test' }
    );
    const asAdmin = await ok(clients.admin, 'queue_clear', {});
    assert.equal(
      asAdmin.data.status,
      'pending',
      "an admin's client that cannot ask its person waits for an approval too"
    );
    await approve(d, asAdmin.data.ref);
    const direct = await ok(clients.admin, 'queue_clear', {
      approval_ref: asAdmin.data.ref,
    });
    assert.equal(direct.data.cancelled, 1);
  });

  it('confirms an MCP merge policy patch before changing the defaults', async () => {
    const tool = 'merge_queue_settings';
    const patch = { maxRetries: 5 };
    const request = await ok(clients.admin, tool, { patch });
    assert.equal(request.data.status, 'pending');
    const original = await ok(clients.admin, tool, {});
    assert.equal(original.data.value.maxRetries, 3);
    await approve(d, request.data.ref);
    const saved = await ok(clients.admin, tool, {
      patch,
      approval_ref: request.data.ref,
    });
    assert.equal(saved.data.value.maxRetries, 5);
  });
});
