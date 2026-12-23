import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

import { checkLandingChoice, landingDecision } from '../landing-decision.mjs';
import { readLane, saveLane } from '../queue-state.mjs';

/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Entry} from '../merge.mjs' */

it('binds a landing choice to the checked candidate and requires a distinct owner with a passkey', async () => {
  await using t = await createTestServices();
  const ctx = /** @type {ModuleContext} */ (/** @type {unknown} */ (t));
  const { projects, queue, approvals } = t.services;
  const project = await projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: 'https://example.test/owner/demo.git',
    defaultBranch: 'main',
    pushBranches: true,
    providerOverrides: { mergeQueue: { enabled: true } },
  });
  const actor = 'person:author';
  const job = await queue.enqueue(
    { project: project.id, title: 'Reviewed work', prompt: 'Implement it.' },
    { by: actor }
  );
  const before = await readLane(ctx, project);
  /** @type {Entry} */
  const entry = {
    id: job.id,
    head: 'a'.repeat(40),
    candidate: 'b'.repeat(40),
    checkedHead: 'b'.repeat(40),
    checkedBase: 'c'.repeat(40),
    base: 'c'.repeat(40),
    reviewedAt: t.clock.now(),
    review: 'review',
    priority: 0,
    depends: [],
    state: 'needs decision',
    requester: actor,
    author: actor,
  };
  const lane = { ...before, entries: [entry] };
  await landingDecision(ctx, lane, entry);
  await saveLane(ctx, before, lane);
  assert.ok(entry.decisionRef);
  const pending = await approvals.pending();
  assert.deepEqual(
    pending.map(({ ref }) => ref),
    [entry.decisionRef]
  );
  const approval = await approvals.get(entry.decisionRef);
  const choice = 'Land tested commit';
  await assert.rejects(checkLandingChoice(ctx, approval, choice, actor), {
    code: 'E_FORBIDDEN',
  });
  const canConfirm = await checkLandingChoice(
    ctx,
    approval,
    choice,
    'person:owner'
  );
  assert.equal(canConfirm, true);
  const decision = {
    approve: true,
    by: 'person:owner',
    via: 'web',
    roles: ['owner'],
    option: choice,
  };
  await assert.rejects(approvals.decide(approval.ref, decision), {
    code: 'E_FORBIDDEN',
  });
  await approvals.decide(approval.ref, { ...decision, passkeyConfirmed: true });
  const moved = { ...entry, base: 'd'.repeat(40) };
  await landingDecision(ctx, lane, moved);
  assert.equal(moved.approved, undefined);
  await landingDecision(ctx, lane, entry);
  assert.equal(entry.approved, decision.by);
  assert.equal(entry.approvedHead, entry.candidate);
  assert.equal(entry.approvedBase, entry.base);
});
