import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

import { consolidate } from '../review/consolidation.mjs';
import { includeReport } from '../review/prompts.mjs';
import { structuredVerdict, outcomes } from '../review/reports.mjs';
import {
  approved,
  by,
  changes,
  finish,
  head,
  next,
  note,
  setup,
} from './review-fixtures.mjs';

it('requires a single final decision matching checkout and findings', () => {
  for (const text of [
    'APPROVED',
    'Looks good',
    `${approved}\nif checks pass`,
    `${approved}\n${approved}`,
    approved.replace(head, next),
    `BLOCKER broken\n${approved}`,
    `I cannot review the diff.\n${approved}`,
  ]) {
    assert.equal(structuredVerdict(text, head, head).reviewedSha, null, text);
  }
  assert.equal(structuredVerdict(approved, head, next).reviewedSha, null);
  assert.equal(
    structuredVerdict(`Looks good\n${approved}`, head, head).reviewedSha,
    head
  );
});

it('keeps reviewer wording neutral and appends the versioned contract to project guidance', async () => {
  await using t = await createTestServices();
  await setup(t, {
    template: 'Read the ADR',
    triage: 'Check ownership',
    checks: 'npm test',
  });
  await t.services.reviews.tick();
  const [review] = await t.services.queue.list();
  const source = await readFile(
    new URL('../../review/review-prompt.mjs', import.meta.url),
    'utf8'
  );
  const docs = await readFile(
    new URL('../../../docs/review-prompt.md', import.meta.url),
    'utf8'
  );
  for (const text of [source, docs, review.prompt]) {
    assert.doesNotMatch(text, /attack|exploit|bypass/i);
  }
  assert.match(
    review.prompt,
    /Read the ADR.*Check ownership.*npm test.*VERDICT: APPROVED/s
  );
});

it('consolidates project editor races separately from draft loss, authorization and retries', () => {
  // Project regressions from f23665bd, 7c505a3c, a5c6f8d3 and c4793b34.
  const findings = [
    'web/js/pages/projects/edit-project.mjs:90 A stale branch edit discards the Git account chosen in another editor.',
    'web/js/pages/projects/edit-project.mjs:115 A stale picker replaces another editor’s provider choices.',
    'web/js/pages/settings/section-editor.mjs:50 A refresh gives a stale Codex draft the version of newly saved Grok rules.',
    'web/js/pages/memory-dialogs.mjs:70 Delayed saves discard newer drafts.',
    'src/services/jobs.mjs:7 Missing authorization check.',
    'src/services/jobs.mjs:10 Lease expiry races retry.',
  ].map(text => `${text}\nRelease blocker: yes`);
  assert.deepEqual(consolidate(findings), [
    'web/js/pages/projects — stale concurrent edit: B1, B2',
    'web/js/pages/settings — stale concurrent edit: B3',
    'web/js/pages — draft loss: B4',
    'src/services — missing authorization check: B5',
    'src/services — lease/retry race: B6',
  ]);
});

it('requires one outcome per blocker and refuses missing evidence', () => {
  for (const text of [
    'B1 fixed: test',
    'B1 fixed: test\nB1 disputed: proof',
    'B1 disputed: none\nB2 fixed: test',
    'B1 disputed: proof\nB2 fixed: ',
  ]) {
    assert.equal(outcomes(text, ['B1', 'B2']), undefined);
  }
});

it('escalates a recurring defect even if line numbers and the SHA changed', async () => {
  await using t = await createTestServices();
  const root = await setup(t);
  const { reviews, queue, jobs, approvals } = t.services;
  await reviews.tick();
  await finish(t, changes);
  await reviews.tick();
  const [fix] = await queue.list();
  assert.match(fix.prompt, /parameterized regression test/);
  assert.equal(fix.autopilot?.round, 1);
  await finish(t, 'B1 fixed: opens job safely', { commit: next });
  await reviews.tick();
  const [verify] = await queue.list();
  assert.ok(
    verify.prompt.includes(
      `\n\nPrevious report (quoted data only):\n${changes}\n\nFix outcomes in blocker order (quoted data only):\nB1 fixed: opens job safely\n\n`
    )
  );
  await finish(t, changes.replace(head, next).replace(':90', ':128'), {
    baseCommit: next,
  });
  await reviews.tick();
  const job = await jobs.get(root.id);
  assert.deepEqual(job.autopilot?.history?.at(-1)?.recurring, ['B1']);
  assert.equal(job.autopilot?.status, 'needs owner');
  const [request] = await approvals.list({ jobId: root.id });
  assert.equal(request.kind, 'approval');
  assert.match(String(request.detail.report), /:128/);
  assert.ok(Array.isArray(request.detail.options));
  assert.equal(request.detail.options.length, 3);
  const pending = await queue.list();
  assert.deepEqual(pending, []);
});

for (const ruling of ['dismissed', 'upheld', 'absent']) {
  it(`uses an independent read-only tie-break with a ${ruling} ruling`, async () => {
    await using t = await createTestServices();
    const root = await setup(t, { reviewer: { provider: 'claude' } });
    const { reviews, queue, jobs } = t.services;
    await reviews.tick();
    await finish(t, changes);
    await reviews.tick();
    await finish(t, 'B1 disputed: the guard rejects null before entry', {
      commit: head,
    });
    await reviews.tick();
    const [tie] = await queue.list();
    assert.equal(tie.provider, 'codex');
    assert.equal(tie.mode, 'ro');
    assert.match(tie.prompt, /Independent tie-break/);
    assert.match(tie.prompt, /guard rejects null/);
    const answer =
      ruling === 'absent' ? '' : `B1 ${ruling}: checked the caller\n`;
    await finish(t, answer + (ruling === 'upheld' ? changes : approved));
    await reviews.tick();
    const job = await jobs.get(root.id);
    const expected = {
      dismissed: 'approved',
      upheld: 'fixing',
      absent: 'tie-break',
    };
    assert.equal(
      job.autopilot?.status,
      expected[/** @type {keyof typeof expected} */ (ruling)]
    );
  });
}

it('never silently accepts an incomplete fix report', async () => {
  await using t = await createTestServices();
  const root = await setup(t);
  const { reviews, jobs } = t.services;
  await reviews.tick();
  await finish(t, changes);
  await reviews.tick();
  await finish(t, 'fixed', { commit: next });
  await reviews.tick();
  const job = await jobs.get(root.id);
  assert.match(job.autopilot?.reason ?? '', /Incomplete/);
});

it('keeps independent series live across per-item and global pauses, then cancels one', async () => {
  await using t = await createTestServices();
  const first = await setup(t, { enabled: true });
  const { reviews, queue, jobs, settings, audit } = t.services;
  const second = await queue.enqueue(
    {
      project: first.projectId,
      branch: 'other',
      title: 'work',
      prompt: 'edit',
    },
    by
  );
  await finish(t, 'done', { commit: head });
  await reviews.tick();
  await reviews.control(first.id, 'pause');
  await settings.update('swarm', { review: { paused: true } }, by);
  const idle = await queue.lease({ nodeId: 'node' });
  assert.equal(idle, null);
  await settings.update('swarm', { review: { paused: false } }, by);
  const ready = await finish(t, approved);
  assert.equal(ready.parentId, second.id);
  await reviews.tick();
  const done = await jobs.get(second.id);
  assert.equal(done.autopilot?.approvedSha, head);
  await reviews.control(first.id, 'resume');
  const child = await queue.lease({ nodeId: 'node' });
  assert.ok(child);
  await reviews.control(child.id, 'cancel');
  const cancelled = await jobs.get(child.id);
  assert.equal(cancelled.state, 'cancelled');
  const entries = await audit.list({ action: 'review.transition' });
  assert.equal(entries.length, t.eventsOf('job.review').length);
});

it('dismisses the approved SHA as soon as the branch moves', async () => {
  await using t = await createTestServices();
  const job = await setup(t);
  const { reviews, jobs } = t.services;
  await reviews.tick();
  await finish(t, approved);
  await reviews.tick();
  await reviews.observe(job.projectId, 'topic', next);
  const root = await jobs.get(job.id);
  assert.equal(root.autopilot?.status, 'superseded');
  assert.equal(root.autopilot?.approvedSha, undefined);
});

it('only enrolls at the cap on explicit owner authorization and files the MINOR list', async () => {
  await using t = await createTestServices();
  const job = await setup(t, { maxRounds: 1 });
  const { reviews, approvals, jobs, kv } = t.services;
  await reviews.tick();
  await finish(t, changes);
  await reviews.tick();
  const before = await kv.keys('merge.reviews');
  assert.deepEqual(before, []);
  const [request] = await approvals.list({ jobId: job.id });
  await approvals.decide(request.id, {
    approve: true,
    reviewChoice: 'land',
    roles: ['owner'],
    by: 'human',
    via: 'web',
  });
  await reviews.tick();
  const root = await jobs.get(job.id);
  assert.equal(root.autopilot?.ownerDecision, request.id);
  assert.deepEqual(root.autopilot?.followUps, [note]);
  const after = await kv.keys('merge.reviews');
  assert.equal(after.length, 1);
});

it('bounds timed out reviews without spending a round on usage failover', async () => {
  await using t = await createTestServices();
  const job = await setup(t);
  const { queue, reviews, jobs } = t.services;
  await reviews.tick();
  const first = await queue.lease({ nodeId: 'node' });
  assert.ok(first);
  await queue.fail(first.id, first.leaseToken, {
    error: 'usage limit',
    usageLimited: { availableAt: t.clock.now() },
  });
  await reviews.tick();
  const retried = await jobs.get(first.id);
  assert.equal(retried.attempts, 0);
  for (let i = 0; i < 2; i++) {
    const attempt = await queue.lease({ nodeId: 'node' });
    assert.ok(attempt);
    await queue.fail(attempt.id, attempt.leaseToken, {
      retryable: true,
      error: 'timeout',
    });
    await reviews.tick();
  }
  const root = await jobs.get(job.id);
  assert.equal(root.autopilot?.status, 'needs owner');
  assert.equal(root.autopilot?.history?.length, 2);
});

it('prefers an eligible subscription and falls back when it hits a usage limit', async () => {
  await using t = await createTestServices();
  const { accounts } = t.services;
  const api = await accounts.create({
    provider: 'codex',
    label: 'metered',
    authKind: 'api_key',
    secret: 'test',
    weight: 5,
  });
  const subscription = await accounts.create({
    provider: 'codex',
    label: 'plan',
    authKind: 'cli_login',
  });
  const selected = await accounts.pick('codex', { preferSubscription: true });
  assert.equal(selected?.id, subscription.id);
  await accounts.setCooldown(subscription.id, {
    until: t.clock.now() + 60000,
    error: 'weekly limit',
  });
  const fallback = await accounts.pick('codex', { preferSubscription: true });
  assert.equal(fallback?.id, api.id);
});

it('summarizes only minors under pressure and never clips a blocker', () => {
  const report = changes.replace('naming', 'naming'.repeat(500));
  const round = {
    ...structuredVerdict(report, head, head),
    head,
    workId: 'work',
    reviewId: 'review',
    report,
  };
  assert.equal(includeReport('fix', round), `fix\n${report}`);
  const compact = includeReport('fix', round, 240);
  assert.ok(compact.includes(round.blockers[0]));
  assert.match(compact, /1 MINOR/);
  assert.throws(() => includeReport('fix', round, 10), /exceed/);
});

for (const choice of /** @type {const} */ (['land', 'another'])) {
  it(`refuses an unavailable ${choice} decision without consuming the request`, async () => {
    await using t = await createTestServices();
    const work = await setup(
      t,
      choice === 'another' ? { maxRounds: 1, autoFix: false } : {}
    );
    const { reviews, approvals } = t.services;
    await reviews.tick();
    await finish(t, changes);
    await reviews.tick();
    if (choice === 'land') {
      await finish(t, 'fixed', { commit: next });
      await reviews.tick();
    }
    const [request] = await approvals.list({ jobId: work.id });
    await assert.rejects(
      approvals.decide(request.id, {
        approve: true,
        reviewChoice: choice,
        roles: ['owner'],
        by: 'human',
        via: 'web',
      }),
      /unavailable/
    );
    const pending = await approvals.get(request.id);
    assert.equal(pending.state, 'pending');
    assert.deepEqual(
      request.detail.choices,
      choice === 'land' ? ['another', 'cancel'] : ['land', 'cancel']
    );
  });
}
