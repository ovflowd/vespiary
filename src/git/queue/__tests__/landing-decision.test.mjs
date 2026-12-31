import assert from 'node:assert/strict';
import { it } from 'node:test';

import { addOwner, createUpgradedServices } from '#test/services.mjs';

import {
  checkLandingChoice,
  landingDecision,
  notePasskey,
} from '../landing-decision.mjs';
import { readLane, saveLane } from '../state.mjs';

/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Entry} from '../merge.mjs' */

it('binds a landing choice to the checked candidate and requires a distinct owner with a passkey', async () => {
  await using t = await createUpgradedServices();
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
  await addOwner(t, 'owner');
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
  /**
   * The only request that waits for an answer.
   * @returns {Promise<string | undefined>}
   */
  const asked = async () => {
    await landingDecision(ctx, lane, entry);
    const pending = await approvals.pending();
    assert.deepEqual(
      pending.map(({ ref }) => ref),
      [entry.decisionRef]
    );
    return entry.decisionRef;
  };
  const first = await asked();
  t.clock.advance(25 * 3600000);
  await approvals.expireDue();
  const second = await asked();
  assert.notEqual(second, first);
  assert.ok(entry.decisionRef);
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
  assert.deepEqual(canConfirm, { lands: true, own: false, allowed: true });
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
  await t.services.webSessions.addCredential({
    id: 'key-owner',
    userLabel: 'Desk',
    personId: 'owner',
    publicKey: Buffer.from('key'),
  });
  await notePasskey(ctx, approval, { by: decision.by, passkey: 'key-owner' });
  await approvals.decide(approval.ref, { ...decision, passkeyConfirmed: true });
  const moved = { ...entry, base: 'd'.repeat(40) };
  await landingDecision(ctx, lane, moved);
  assert.equal(moved.approved, undefined);
  await landingDecision(ctx, lane, entry);
  assert.equal(entry.approved, decision.by);
  assert.equal(entry.approvedHead, entry.candidate);
  assert.equal(entry.approvedBase, entry.base);
  // A person's answer stands for good, unlike a request nobody answered.
  const parked = { ...entry, candidate: 'e'.repeat(40), decisionRef: '' };
  await landingDecision(ctx, lane, parked);
  const { decisionRef } = parked;
  await approvals.decide(decisionRef, { ...decision, option: 'Keep parked' });
  t.clock.advance(25 * 3600000);
  await approvals.expireDue();
  await landingDecision(ctx, lane, parked);
  assert.equal(parked.decisionRef, decisionRef);
});
