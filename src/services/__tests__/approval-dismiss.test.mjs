import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createProject, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

/** @import { ApprovalsService } from '../types.d.ts' */

const origin = { by: 'token:orchestrator' };
const owner = { by: 'Owner', via: 'web', roles: ['owner'] };
const approver = { by: 'Ann', via: 'web', roles: ['approver'] };
const push = {
  kind: 'gate',
  summary: 'git push --force origin main',
  requestedBy: 'token:agent',
};

/** @param {string} job - Parked job the first option would queue again
 * @returns {Parameters<ApprovalsService['createDecision']>[0]}
 * A decision whose first option queues the job */
const resume = job => ({
  title: 'Orchestrator decision',
  context: 'Resume the node?',
  work_ref: job,
  options: [
    {
      label: 'Resume it',
      consequence: 'Queue it again.',
      action: { type: 'resume', job },
    },
    { label: 'Defer', consequence: 'Leave it parked.' },
  ],
  default: 'Defer',
});

for (const driver of DRIVERS) {
  it(`closes a dismissed decision without choosing anything (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { approvals, jobs, queue } = t.services;
    const project = await createProject(t.services);
    const job = await queue.enqueue(
      { project: project.id, title: 'Node', prompt: 'Work.' },
      origin
    );
    await queue.park(job.id, origin);
    const asked = await approvals.createDecision(resume(job.id), origin);

    const gone = await approvals.dismiss(asked.ref, owner);

    assert.equal(gone.state, 'cancelled');
    assert.equal(gone.dismissed, true);
    assert.equal(gone.decidedBy, 'Owner');
    assert.equal(gone.decidedVia, 'web');
    assert.equal(gone.detail.choice, undefined);
    const parked = await jobs.get(job.id);
    assert.equal(parked.state, 'parked');
    const [answer] = await approvals.decisionAnswers(origin.by);
    assert.equal(answer.dismissed, true);
    assert.equal(answer.choice, undefined);
    await assert.rejects(approvals.dismiss(asked.ref, owner), {
      code: 'E_CONFLICT',
    });

    const again = await approvals.createDecision(resume(job.id), origin);
    assert.equal(again.ref, gone.ref);
    const open = await approvals.pending();
    assert.equal(open.length, 0);
    t.clock.advance(gone.expiresAt - t.clock.now());
    await approvals.expireDue();
    const kept = await approvals.get(gone.ref);
    assert.equal(kept.state, 'cancelled');
    const still = await jobs.get(job.id);
    assert.equal(still.state, 'parked');
    const later = await approvals.createDecision(resume(job.id), origin);
    assert.notEqual(later.ref, gone.ref);
    assert.equal(later.state, 'pending');
  });

  it(`knows a dismissed question read off a reply (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { approvals } = t.services;
    const input = {
      title: 'Should I resume the node?',
      context: 'Should I resume the node?',
      options: [
        { label: 'Answer in note', consequence: 'Return instructions.' },
        { label: 'Defer', consequence: 'Leave it parked.' },
      ],
      default: 'Defer',
    };
    const first = await approvals.createDecision(input, {
      ...origin,
      key: 'turn-1',
      detected: true,
    });
    await approvals.dismiss(first.ref, owner);
    const again = await approvals.createDecision(
      { ...input, context: 'As I said.\nShould I resume the node?' },
      { ...origin, key: 'turn-2', detected: true }
    );
    assert.equal(again.ref, first.ref);
  });

  it(`does not file a dismissed request again (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { approvals } = t.services;
    const first = await approvals.create(push);
    await approvals.dismiss(first.ref, approver);

    const again = await approvals.create(push);
    assert.equal(again.ref, first.ref);
    assert.equal(again.state, 'cancelled');
    const other = await approvals.create({ ...push, summary: 'git push' });
    assert.equal(other.state, 'pending');

    // A withdrawal is not a dismissal: whoever withdrew may ask again.
    await approvals.cancel(other.ref, { by: 'token:agent' });
    const asked = await approvals.create({ ...push, summary: 'git push' });
    assert.notEqual(asked.ref, other.ref);
  });

  it(`takes a dismissal only from who may answer (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { approvals } = t.services;
    const gate = await approvals.create(push);
    const forOwners = await approvals.create(
      { kind: 'review-cap', summary: 'Round limit', requestedBy: 'autopilot' },
      { system: true }
    );
    const decision = await approvals.createDecision(
      {
        title: 'Choose',
        context: 'Which?',
        options: [
          { label: 'A', consequence: 'A.' },
          { label: 'B', consequence: 'B.' },
        ],
      },
      origin
    );
    const member = { by: 'Mo', via: 'web', roles: ['member'] };
    for (const { request, actor } of [
      { request: gate, actor: member },
      { request: forOwners, actor: approver },
      { request: decision, actor: approver },
    ]) {
      await assert.rejects(approvals.dismiss(request.ref, actor), {
        code: 'E_FORBIDDEN',
      });
      const kept = await approvals.get(request.ref);
      assert.equal(kept.state, 'pending');
    }
  });

  it(`expires instead of dismissing a request past its time (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { approvals } = t.services;
    const late = await approvals.create(push);
    t.clock.advance(late.expiresAt - t.clock.now());
    await assert.rejects(approvals.dismiss(late.ref, owner), {
      code: 'E_CONFLICT',
    });
    const kept = await approvals.get(late.ref);
    assert.equal(kept.state, 'expired');
    assert.equal(kept.dismissed, undefined);
  });
}
