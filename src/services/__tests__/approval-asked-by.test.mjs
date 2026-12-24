import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

/** @type {Awaited<ReturnType<typeof createTestServices>>} */
let t;
beforeEach(async () => {
  t = await createTestServices();
});
afterEach(() => t.cleanup());

describe('approvals.askedBy: who asked, by the stored id', () => {
  it('tells two tokens of one label apart', async () => {
    const { approvals, tokens } = t.services;
    const first = await tokens.create({ label: 'shared', role: 'operator' });
    const second = await tokens.create({ label: 'shared', role: 'operator' });
    const approval = await approvals.create({
      kind: 'git.push',
      summary: 'Push the release branch',
      requestedBy: 'token:shared',
      requesterId: first.id,
    });

    const byRef = await approvals.askedBy(approval.ref, {
      principal: first.id,
    });
    const twin = await approvals.askedBy(approval.id, { principal: second.id });
    const name = await approvals.askedBy(approval.id, {
      principal: 'token:shared',
    });
    assert.deepEqual([byRef, twin, name], [true, false, false]);
  });

  it('answers null for an approval stored without the id of who asked', async () => {
    const { approvals } = t.services;
    const approval = await approvals.create({
      kind: 'git.push',
      summary: 'Push the release branch',
      requestedBy: 'token:old',
    });
    await t.store.run('UPDATE approvals SET requester_id = NULL WHERE id = ?', [
      approval.id,
    ]);

    const asked = await approvals.askedBy(approval.id, {
      principal: 'token:old',
    });
    assert.equal(asked, null);
  });

  it('keeps what an OAuth client asked with the client, whichever of its tokens asks', async () => {
    const { approvals, tokens } = t.services;
    const scope = 'oauth:oc_one';
    const label = 'oauth:Desk (oc_one)';
    const earlier = await tokens.create({ label, role: 'operator', scope });
    const later = await tokens.create({ label, role: 'operator', scope });
    const other = await tokens.create({
      label,
      role: 'operator',
      scope: 'oauth:oc_two',
    });
    const plain = await tokens.create({ label, role: 'operator' });
    const scoped = await tokens.create({
      label,
      role: 'operator',
      scope: 'job:j_1',
    });
    const approval = await approvals.create({
      kind: 'git.push',
      summary: 'Push the release branch',
      requestedBy: `token:${label}`,
      requesterId: earlier.id,
    });
    await tokens.revoke(earlier.id);

    const answers = [];
    for (const caller of [
      { principal: later.id, scope },
      { principal: other.id, scope: 'oauth:oc_two' },
      { principal: plain.id, scope: null },
      { principal: scoped.id, scope: 'job:j_1' },
    ]) {
      const asked = await approvals.askedBy(approval.id, caller);
      answers.push(asked);
    }
    assert.deepEqual(answers, [true, false, false, false]);

    const byScoped = await approvals.create({
      kind: 'git.push',
      summary: 'Push the release tag',
      requestedBy: `token:${label}`,
      requesterId: scoped.id,
    });
    const twin = await tokens.create({
      label,
      role: 'operator',
      scope: 'job:j_1',
    });
    const shared = await approvals.askedBy(byScoped.id, {
      principal: twin.id,
      scope: 'job:j_1',
    });
    assert.equal(shared, false, 'only an OAuth scope names a client');
  });
});
