import assert from 'node:assert/strict';
import { it } from 'node:test';

import { changes, finish, setup } from '#test/review.mjs';
import { createTestServices } from '#test/services.mjs';

/** @import {TestServices} from '#test/types.d.ts' */
/** @import {z} from 'zod' */
/** @import {ruleInput} from '../standing-approvals.mjs' */
/** @import { Person } from '../types.d.ts' */

/** @param {TestServices} t - Test store
 * @param {string} projectId - Exact rule scope
 * @param {z.input<typeof ruleInput>['kind']} kind - Approved escalation
 * @param {number} maxRounds - Total attempt allowance
 * @returns {Promise<{ owner: Person, rule:
 * Awaited<ReturnType<TestServices['services']['approvals']['saveRule']>> }>}
 */
async function authorize(t, projectId, kind, maxRounds) {
  const owner = await t.services.people.create({
    name: 'Owner',
    roles: ['owner'],
  });
  const rule = await t.services.approvals.saveRule(
    { id: owner.id, via: 'web' },
    {
      kind,
      projectIds: [projectId],
      maxRounds,
      expiresAt: t.clock.now() + 3600000,
    }
  );
  return { owner, rule };
}

/** @param {TestServices} t - Test store */
async function failReview(t) {
  const { queue, reviews } = t.services;
  const attempt = await queue.lease({ nodeId: 'node' });
  assert.ok(attempt);
  await queue.fail(attempt.id, attempt.leaseToken, {
    retryable: true,
    error: 'timed out',
  });
  await reviews.tick();
  t.clock.advance(60000);
  await reviews.tick();
}

it('retries reviewer failures only within the standing ceiling and records the original request', async () => {
  await using t = await createTestServices();
  const root = await setup(t);
  const { owner, rule } = await authorize(
    t,
    root.projectId,
    'reviewer-failed',
    5
  );
  const { approvals, reviews, audit, jobs } = t.services;
  await reviews.tick();
  await failReview(t);
  await failReview(t);
  await failReview(t);
  const [approved] = await approvals.list({ state: 'approved' });
  assert.ok(approved);
  assert.equal(approved.decidedVia, 'standing-rule');
  assert.equal(approved.deciderPersonId, owner.id);
  assert.equal(approved.detail.standingRuleId, rule.id);
  assert.equal(approved.detail.choice, 'another');
  const entries = await audit.list({ action: 'approval.standing-rule' });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].actorPersonId, owner.id);
  assert.equal(entries[0].target, approved.ref);
  assert.deepEqual(entries[0].data?.rule, rule);
  assert.match(
    JSON.stringify(entries[0].data?.request),
    /Reviewer failed twice/
  );
  await failReview(t);
  await failReview(t);
  await reviews.tick();
  const pending = await approvals.list({ state: 'pending' });
  assert.equal(pending.length, 1);
  assert.match(pending[0].summary, /Standing approval round limit reached/);
  const job = await jobs.get(root.id);
  assert.equal(job.autopilot?.history?.length, 5);
});

it('retries after repeated invalid structured reviews', async () => {
  await using t = await createTestServices();
  const root = await setup(t, { convergence: 'converge' });
  const { rule } = await authorize(t, root.projectId, 'structured-invalid', 6);
  const { approvals, reviews, queue } = t.services;
  await reviews.tick();
  for (let i = 0; i < 3; i++) {
    await finish(t, 'No JSON');
    await reviews.tick();
    t.clock.advance(60000);
    await reviews.tick();
  }
  const [approved] = await approvals.list({ state: 'approved' });
  assert.equal(approved.detail.standingRuleId, rule.id);
  assert.match(approved.summary, /Structured review was invalid twice/);
  const [retry] = await queue.list({ state: 'queued' });
  assert.equal(retry.kind, 'review');
});

it('continues the ordinary round limit through one more fix and review', async () => {
  await using t = await createTestServices();
  await t.services.settings.update('swarm', { review: { autoExtend: false } });
  const root = await setup(t, { maxRounds: 1 });
  const { rule } = await authorize(t, root.projectId, 'round-limit', 2);
  const { approvals, reviews, queue } = t.services;
  await reviews.tick();
  await finish(t, changes);
  await reviews.tick();
  const [approved] = await approvals.list({ state: 'approved' });
  assert.equal(approved.detail.standingRuleId, rule.id);
  assert.match(approved.summary, /Review round limit reached/);
  const [fix] = await queue.list({ state: 'queued' });
  assert.equal(fix.title, 'Fix work');
});

for (const state of ['revoked', 'expired', 'removed owner', 'other project']) {
  it(`requires a normal approval when the standing rule is ${state}`, async () => {
    await using t = await createTestServices();
    const root = await setup(t);
    const { approvals, reviews, people, projects, jobs } = t.services;
    let project = { id: root.projectId };
    if (state === 'other project') {
      project = await projects.create({
        name: 'other',
        sourceKind: 'path',
        source: '/srv/other',
      });
    }
    const { owner, rule } = await authorize(
      t,
      project.id,
      'reviewer-failed',
      5
    );
    if (state === 'revoked') {
      await approvals.revokeRule(rule.id, { actor: owner.id, via: 'web' });
    }
    if (state === 'expired') {
      t.clock.advance(3600000);
    }
    if (state === 'removed owner') {
      await people.create({ name: 'Other owner', roles: ['owner'] });
      await people.update(owner.id, { roles: ['approver'] });
    }
    await reviews.tick();
    await failReview(t);
    await failReview(t);
    await failReview(t);
    const listed = await approvals.list({});
    assert.deepEqual(listed, []);
    const stuck = await jobs.get(root.id);
    assert.equal(stuck.autopilot?.status, 'stuck');
  });
}

it('leaves the hard round limit to an owner even with a matching project rule', async () => {
  await using t = await createTestServices();
  await t.services.settings.update('swarm', { review: { maxTotalRounds: 1 } });
  const root = await setup(t, { maxRounds: 1 });
  await authorize(t, root.projectId, 'round-limit', 10);
  const { approvals, reviews } = t.services;
  await reviews.tick();
  await finish(t, changes);
  await reviews.tick();
  const [pending] = await approvals.list({ state: 'pending' });
  assert.match(pending.summary, /Total review round limit reached/);
  const approved = await approvals.list({ state: 'approved' });
  assert.deepEqual(approved, []);
});
