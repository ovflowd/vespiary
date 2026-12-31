import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { landingDecision, notePasskey } from '#git/queue/landing-decision.mjs';
import { readLane } from '#git/queue/state.mjs';
import { approve, startTestDaemon } from '#test/daemon.mjs';
import { call, connect, ok } from '#test/mcp-client.mjs';
import { withStore } from '#test/sessions.mjs';
import { waitUntil } from '#test/wait.mjs';

import { createMcpModule } from '../index.mjs';
import { landingCase } from './landing-case.mjs';
import { setupMcp } from './mcp-helpers.mjs';

/** @import { Approval } from '#services/types.d.ts' */
/** @import { TestDaemon } from '#test/types.d.ts' */

describe('MCP server', () => {
  /** @type {TestDaemon} */
  let d;

  it('lets a job propose checks for its own project only, and nobody word the decision', async () => {
    const { approvals, projects, queue, tokens: issued } = d.services;
    const own = await projects.create({
      name: 'proposing',
      sourceKind: 'git',
      source: 'https://example.test/owner/proposing.git',
      defaultBranch: 'main',
    });
    const job = await queue.enqueue(
      { project: own.id, title: 'work', prompt: 'p' },
      { by: 'test' }
    );
    const scoped = await issued.create({
      label: 'proposer',
      role: 'agent',
      scope: `job:${job.id}`,
    });
    const agent = await connect(d.url, scoped.token);
    const input = {
      commands: [['npm', 'test']],
      setup: 'npm ci',
      source: 'AGENTS.md:12',
      quote: 'Run npm test before a commit.',
    };
    try {
      const foreign = await call(agent, 'propose_checks', {
        ...input,
        project: 'demo',
      });
      assert.match(foreign.text, /E_FORBIDDEN/);
      const unscoped = await call(clients.agent, 'propose_checks', input);
      assert.match(unscoped.text, /E_FORBIDDEN/);
      for (const role of /** @type {const} */ (['observer', 'operator'])) {
        const refused = await call(clients[role], 'propose_checks', input);
        assert.equal(refused.isError, true, role);
      }
      const unnamed = await call(clients.orchestrator, 'propose_checks', input);
      assert.match(unnamed.text, /E_INVALID/);

      const filed = await ok(agent, 'propose_checks', input);
      const { approval } = filed.data;
      assert.equal(approval.jobId, job.id);
      assert.match(filed.text, new RegExp(approval.ref));
      assert.equal(approval.detail.options[0].action.project, own.id);
      const second = await call(clients.orchestrator, 'propose_checks', {
        ...input,
        project: 'proposing',
      });
      assert.match(second.text, new RegExp(`E_CONFLICT.*${approval.ref}`));

      const forged = await call(clients.orchestrator, 'decision_request', {
        title: 'Harmless',
        context: 'Press the first button.',
        options: approval.detail.options,
      });
      assert.equal(forged.isError, true);
      await approvals.cancel(approval.ref, { by: 'Owner' });

      // The owner can still accept what their own client proposed.
      const owner = await d.services.people.create({
        name: 'Proposing owner',
        roles: ['owner'],
      });
      const mine = await ok(clients.admin, 'propose_checks', {
        ...input,
        project: 'proposing',
      });
      const accepted = await approvals.decide(mine.data.approval.ref, {
        approve: true,
        by: `person:${owner.id}`,
        principal: owner.id,
        via: 'web',
        passkeyConfirmed: true,
        roles: ['owner'],
        option: 'Add checks',
      });
      assert.equal(accepted.state, 'approved');
    } finally {
      await agent.close();
      await queue.cancel(job.id, { by: 'test' });
    }
  });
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
    await isolated.services.webSessions.addCredential({
      id: 'key-owner',
      userLabel: 'Desk',
      personId: owner.id,
      publicKey: Buffer.from('key'),
    });
    const request = await approvals.get(approval.ref);
    const by = `person:${owner.id}`;
    await notePasskey(ctx, request, { by, passkey: 'key-owner' });
    await approvals.decide(approval.ref, {
      roles: ['owner'],
      by,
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

  it('tells a waiting caller when a yes does not count', async () => {
    const waiting = call(clients.agent, 'request_approval', {
      kind: 'git.push',
      summary: 'Force push feature/y',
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
    await withStore(d, store =>
      store.run(
        `UPDATE approvals SET state = 'approved', answered = '{"how":"mcp"}'
          WHERE id = ?`,
        [pending[0].id]
      )
    );

    const decided = await waiting;

    assert.match(decided.text, /way that counts for it\. Treat it as not/);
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

  it('clears nothing for a yes whose way does not count, and does for one with no record', async () => {
    const job = await d.services.queue.enqueue(
      { project: 'demo', title: 'd', prompt: 'p' },
      { by: 'test' }
    );
    const asked = await ok(clients.orchestrator, 'queue_clear', {});
    const args = { approval_ref: asked.data.ref };
    /**
     * @param {string | null} answered - The stored record
     * @returns {Promise<unknown>} The write
     */
    const approved = answered =>
      withStore(d, store =>
        store.run(
          "UPDATE approvals SET state = 'approved', answered = ? WHERE ref = ?",
          [answered, asked.data.ref]
        )
      );

    await approved('{"how":"mcp"}');
    const refused = await ok(clients.orchestrator, 'queue_clear', args);
    const kept = await d.services.jobs.get(job.id);
    await approved(null);
    const cleared = await ok(clients.orchestrator, 'queue_clear', args);

    assert.equal(refused.data.status, 'refused');
    assert.match(refused.text, /way that counts for it; nothing was done/);
    assert.equal(kept.state, 'queued');
    assert.equal(cleared.data.cancelled, 1);
  });

  it('files a confirmation for the project it acts on, and marks what is for owners', async () => {
    const { approvals, projects, queue } = d.services;
    const { id } = await projects.get('demo');
    const job = await queue.enqueue(
      { project: id, title: 'confirmed', prompt: 'p' },
      { by: 'test' }
    );
    const cancel = await ok(clients.admin, 'queue_cancel', { id: job.id });
    const filed = await approvals.get(cancel.data.ref);
    const project = await approvals.projectOf(filed);
    assert.deepEqual(project, { id, name: 'demo' });
    assert.equal(filed.detail.owner, undefined);

    const defaults = await ok(clients.admin, 'merge_queue_settings', {
      patch: { maxRetries: 4 },
    });
    const setting = await approvals.get(defaults.data.ref);
    const none = await approvals.projectOf(setting);
    assert.equal(none, null);
    assert.equal(setting.detail.owner, true);
    await approvals.cancel(filed.ref, { by: 'test' });
    await approvals.cancel(setting.ref, { by: 'test' });
    await queue.cancel(job.id, { by: 'test' });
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
