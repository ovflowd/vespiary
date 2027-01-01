import assert from 'node:assert/strict';
import { it } from 'node:test';

import { digest } from '#git/queue/policy.mjs';
import { classify, needsTriage } from '#src/review/convergence.mjs';
import { backfill } from '#store/migrations/060_review_convergence_mode.mjs';
import { git } from '#test/executor.mjs';
import { chains } from '#test/review-chains.mjs';
import {
  approved as approvalReport,
  block,
  by,
  changes,
  finding,
  finish,
  head,
  inspected,
  next,
  publishedReviewSource,
  report,
  setup,
} from '#test/review.mjs';
import { createTestServices } from '#test/services.mjs';

import { replayRound, shipAnswer, startTriage } from './review-fixture.mjs';

/** @import {Finding} from '#src/review/contract.mjs' */
/** @import {ApprovalDecision} from '#services/types.d.ts' */
/** @import {TestServices} from '#test/types.d.ts' */

it('records a complete converge review with no findings as approved', async () => {
  await using t = await createTestServices();
  const root = await setup(t, { convergence: 'converge' });
  await t.services.reviews.tick();
  const review = await finish(t, report(head, []));
  assert.equal(review.metadata.verdict, 'APPROVED');
  assert.equal(review.metadata.reviewedSha, head);
  assert.equal(review.metadata.reviewBlocked, false);
  await t.services.reviews.tick();
  const work = await t.services.jobs.get(root.id);
  assert.equal(work.autopilot?.status, 'approved');
  assert.equal(work.autopilot.history?.[0].finishedAt, review.finishedAt);
});

it('keeps wrong results and decision violations out of automatic approval', async () => {
  await using t = await createTestServices();
  const root = await setup(t, { convergence: 'converge' });
  await t.services.reviews.tick();
  const [request] = await t.services.queue.list();
  assert.match(request.prompt, /wrong-result.*decision-violation/);
  assert.match(request.prompt, /out-of-scope and blocking false.*target base/);
  const items = [
    finding({ class: 'wrong-result', blocking: false, severity: 'medium' }),
    finding({
      class: 'decision-violation',
      blocking: false,
      reproduction: null,
    }),
  ];
  const review = await finish(t, report(head, items));
  assert.equal(review.metadata.verdict, 'CHANGES REQUESTED');
  await t.services.reviews.tick();
  const work = await t.services.jobs.get(root.id);
  assert.equal(work.autopilot?.status, 'fixing');
  assert.equal(work.autopilot.history?.[0].blockers.length, 2);
  const [fix] = await t.services.queue.list();
  assert.match(fix.prompt, /expand parameterized test names/);
  for (const item of items) {
    assert.equal(classify(item, false, []).blocks, true);
    assert.equal(
      classify({ ...item, origin: 'out-of-scope' }, true, []).blocks,
      false
    );
    assert.equal(
      classify({ ...item, reachable: 'multi-actor race' }, true, []).blocks,
      false
    );
  }
});

it('keeps a test gap alone in the report without starting a fix', async () => {
  await using t = await createTestServices();
  const root = await setup(t, { convergence: 'converge' });
  await t.services.reviews.tick();
  const item = finding({ class: 'test-gap', blocking: true });
  const review = await finish(t, report(head, [item]));
  assert.equal(review.metadata.verdict, 'APPROVED');
  await t.services.reviews.tick();
  const work = await t.services.jobs.get(root.id);
  assert.equal(work.autopilot?.status, 'approved');
  assert.equal(work.autopilot.history?.[0].minors.length, 1);
  assert.equal(
    classify({ ...item, origin: 'introduced-by-fix' }, false, []).blocks,
    true
  );
});

it('applies the release bar and records the deciding rule', () => {
  /** @type {[Partial<Finding>, boolean, string][]} */
  const cases = [
    [{ origin: 'out-of-scope' }, false, 'out-of-scope'],
    [
      { reachable: 'multi-actor race', origin: 'introduced-by-fix' },
      false,
      'concurrent-actors',
    ],
    [{ class: 'test-gap', severity: 'low' }, false, 'below-release-bar'],
    [{ class: 'logic', severity: 'high' }, false, 'below-release-bar'],
    [
      { class: 'logic', severity: 'critical', reproduction: null },
      false,
      'below-release-bar',
    ],
    [
      { class: 'draft-loss', severity: 'critical', reproduction: null },
      true,
      'high-impact-ordinary-flow',
    ],
    [
      { severity: 'high', reachable: 'admin-only', reproduction: null },
      false,
      'below-release-bar',
    ],
    [
      { class: 'access-control', severity: 'medium', reachable: 'admin-only' },
      true,
      'reproduced-release-class',
    ],
    [
      { class: 'crash-wedge', severity: 'medium', reproduction: null },
      false,
      'below-release-bar',
    ],
    [{ origin: 'previous-unfixed', class: 'docs' }, false, 'below-release-bar'],
    [
      { origin: 'introduced-by-fix', class: 'logic' },
      true,
      'introduced-by-fix',
    ],
  ];
  for (const [override, blocks, rule] of cases) {
    assert.deepEqual(classify(finding(override), false, []), {
      ...finding(override),
      blocks,
      rule,
    });
  }
  const item = finding({ class: 'logic', severity: 'low' });
  assert.equal(classify(item, true, []).blocks, true);
  assert.equal(classify(item, false, [item]).rule, 'previous-unfixed');
  const renamed = finding({
    class: 'logic',
    severity: 'low',
    origin: 'previous-unfixed',
    location: { ...item.location, symbol: 'persist', line: 40 },
  });
  assert.equal(classify(renamed, false, [item]).rule, 'previous-unfixed');
  const reclassified = finding({
    class: 'other',
    severity: 'low',
    origin: 'previous-unfixed',
    reproduction: null,
  });
  assert.equal(classify(reclassified, false, [item]).rule, 'previous-unfixed');
  const elsewhere = finding({
    class: 'logic',
    severity: 'low',
    origin: 'previous-unfixed',
    reproduction: null,
    location: { ...item.location, file: 'src/other.mjs', symbol: 'load' },
  });
  assert.equal(classify(elsewhere, false, [item]).rule, 'below-release-bar');
  assert.equal(needsTriage([1, 2], 4), false);
  assert.equal(needsTriage([1, 2, 1], 4), true);
  assert.equal(needsTriage([3, 1, 2], 4), false);
  assert.equal(needsTriage([3, 3, 3, 3], 4), true);
});

for (const [name, kind, counts] of chains) {
  it(`replays ${name} into approval or triage within four rounds`, async () => {
    await using t = await createTestServices();
    const root = await setup(t, { convergence: 'converge' });
    await t.services.settings.update('swarm', { fallbacks: ['claude'] });
    await t.services.reviews.tick();
    for (const [index, count] of counts.slice(0, 4).entries()) {
      await replayRound(t, index, count, { kind });
      const job = await t.services.jobs.get(root.id);
      if (['approved', 'triage'].includes(job.autopilot?.status ?? '')) {
        return;
      }
    }
    assert.fail('Chain did not enter approval or triage');
  });
}

it('measures effective approvals per reviewed work item', async t => {
  for (const ship of [false, true]) {
    await t.test(
      ship ? 'triaged approval' : 'pending owner decision',
      async () => {
        await using db = await createTestServices();
        const { root, item } = await startTriage(db, {
          autoShipWhenTriaged: ship,
        });
        const { reviews } = db.services;
        await finish(
          db,
          block('vespiary-triage', {
            version: 1,
            inspected,
            head,
            status: 'complete',
            answers: [shipAnswer(item)],
          })
        );
        await reviews.tick();
        const metrics = await reviews.metrics([root.projectId]);
        assert.deepEqual(metrics.blockersPerRound, [1]);
        assert.deepEqual(metrics.roundsToApproval, ship ? [1] : []);
        assert.equal(metrics.approvalRate, Number(ship));
        const hidden = await reviews.metrics([]);
        assert.equal(hidden.approvalRate, null);
      }
    );
  }
});

/**
 * Drop the recorded mode, as a chain started before it was recorded.
 * @param {TestServices} t - Review store
 * @param {string} id - Chain root
 * @returns {Promise<string | undefined>}
 */
async function forgetMode(t, id) {
  const row = await t.store.get('SELECT review_data FROM jobs WHERE id=?', [
    id,
  ]);
  const { policy, ...data } = JSON.parse(String(row?.review_data));
  await t.store.run('UPDATE jobs SET review_data=? WHERE id=?', [
    JSON.stringify(data),
    id,
  ]);
  return policy;
}

for (const [configured, format] of /** @type {const} */ ([
  [undefined, /vespiary-review/],
  ['strict', /VERDICT: APPROVED/],
])) {
  it(`runs a chain without a recorded mode as configured (${configured ?? 'default'})`, async () => {
    await using t = await createTestServices();
    const root = await setup(t);
    const { reviews, queue, jobs, projects } = t.services;
    const review = configured ? { convergence: configured } : {};
    await projects.update(root.projectId, { providerOverrides: { review } });
    const recorded = await forgetMode(t, root.id);
    assert.equal(recorded, 'strict');
    await reviews.tick();
    const [job] = await queue.list();
    assert.match(job.prompt, format);
    const series = await jobs.get(root.id);
    assert.equal(series.autopilot?.policy, configured ?? 'converge');
  });
}

it("keeps the owner's land choice when an upgrade moves a strict chain to converge", async () => {
  await using t = await createTestServices();
  const { reviews, approvals, jobs, projects, queue } = t.services;
  const mergeQueue = { enabled: true };
  const { repo, source, commit } = await publishedReviewSource(t);
  const project = await projects.create({
    name: 'demo',
    sourceKind: 'git',
    source,
    defaultBranch: 'main',
    pushBranches: true,
    providerOverrides: {
      mergeQueue,
      review: { maxRounds: 1, convergence: 'strict', autoExtend: false },
    },
  });
  const root = await queue.enqueue(
    { project: project.id, title: 'work', prompt: 'edit' },
    by
  );
  const mergeSource = digest(project.source);
  git(repo, ['branch', `vespiary/${root.id}`, 'topic']);
  await finish(t, 'done', { commit, pushed: true, mergeSource });
  await reviews.tick();
  await finish(t, changes.replace(head, commit), {
    baseCommit: commit,
    mergeSource,
  });
  await reviews.tick();
  const [request] = await approvals.list({ jobId: root.id });
  assert.equal(request.state, 'pending');
  await projects.update(project.id, {
    providerOverrides: {
      mergeQueue,
      review: { maxRounds: 1, autoExtend: false },
    },
  });
  await forgetMode(t, root.id);
  await backfill(t.store);
  const upgraded = await jobs.get(root.id);
  assert.equal(upgraded.autopilot?.policy, 'converge');
  const person = await t.services.people.create({
    name: 'Owner',
    roles: ['owner'],
  });
  /** @type {ApprovalDecision} */
  const decision = {
    approve: true,
    reviewChoice: 'land',
    principal: person.id,
    passkeyConfirmed: true,
    roles: ['owner'],
    by: 'human',
    via: 'web',
  };
  await approvals.decide(request.id, decision);
  const decided = await approvals.get(request.id);
  assert.equal(decided.state, 'approved');
});

it('gives the first converge round after strict rounds a full review', async () => {
  await using t = await createTestServices();
  const root = await setup(t, { maxRounds: 3 });
  const { reviews, jobs, projects } = t.services;
  await reviews.tick();
  await finish(t, changes);
  await reviews.tick();
  await finish(t, 'B1 fixed: tests/job.test.mjs', { commit: next });
  await projects.update(root.projectId, {
    providerOverrides: { review: { maxRounds: 3 } },
  });
  await forgetMode(t, root.id);
  await backfill(t.store);
  await reviews.tick();
  await finish(t, report(next, [finding({ class: 'logic' })]), {
    baseCommit: next,
  });
  await reviews.tick();
  const series = await jobs.get(root.id);
  const round = series.autopilot?.history?.at(-1);
  assert.equal(round?.policy, 'converge');
  assert.equal(round?.findings?.[0].rule, 'full-review');
  assert.equal(round?.blockers.length, 1);
});

it('files a new unrelated finding in a later round as a follow-up', async () => {
  await using t = await createTestServices();
  const root = await setup(t, { convergence: 'converge' });
  const { reviews, jobs } = t.services;
  await reviews.tick();
  await finish(t, report(head, [finding()]));
  await reviews.tick();
  await finish(t, 'B1 fixed: tests/save.test.mjs', { commit: next });
  await reviews.tick();
  const unrelated = finding({
    class: 'logic',
    severity: 'critical',
    origin: 'previous-unfixed',
    location: {
      file: 'src/other.mjs',
      symbol: 'load',
      component: 'settings',
      line: 3,
    },
  });
  await finish(t, report(next, [unrelated]), { baseCommit: next });
  await reviews.tick();
  const series = await jobs.get(root.id);
  assert.equal(series.autopilot?.approvedSha, next);
  assert.equal(
    series.autopilot?.history?.at(-1)?.findings?.[0].rule,
    'below-release-bar'
  );
});

it('reads a strict reviewer that was running when an upgrade switched the chain', async () => {
  await using t = await createTestServices();
  const root = await setup(t);
  const { reviews, jobs, projects } = t.services;
  await reviews.tick();
  const running = await jobs.get(root.id);
  assert.equal(running.autopilot?.policy, 'strict');
  await projects.update(root.projectId, { providerOverrides: { review: {} } });
  await backfill(t.store);
  await finish(t, changes);
  await reviews.tick();
  const series = await jobs.get(root.id);
  const round = series.autopilot?.history?.at(-1);
  assert.equal(series.autopilot?.policy, 'converge');
  assert.equal(series.autopilot?.status, 'fixing');
  assert.equal(series.autopilot?.contractFailures, undefined);
  assert.equal(round?.policy, 'strict');
  assert.equal(round?.blockers.length, 1);
});

it('keeps strict on a legacy approved chain that a manual review reopens', async () => {
  await using t = await createTestServices();
  const root = await setup(t);
  const { reviews, jobs, projects, queue } = t.services;
  await reviews.tick();
  await finish(t, approvalReport);
  await reviews.tick();
  await forgetMode(t, root.id);
  await projects.update(root.projectId, { providerOverrides: { review: {} } });
  await backfill(t.store);
  const replacement = await queue.enqueue(
    {
      project: root.projectId,
      kind: 'review',
      title: 'manual',
      prompt: 'inspect',
      parentId: root.id,
    },
    by
  );
  await finish(t, approvalReport);
  await reviews.tick();
  await reviews.tick();
  const series = await jobs.get(root.id);
  assert.equal(series.autopilot?.status, 'approved');
  assert.equal(series.autopilot?.policy, 'strict');
  assert.equal(series.autopilot?.reviewId, replacement.id);
});

for (const convergence of /** @type {const} */ (['strict', 'converge'])) {
  for (const unreviewed of /** @type {const} */ (['work', 'fix', 'report'])) {
    it(`reviews from the original base when the ${unreviewed} before it had none (${convergence})`, async () => {
      await using t = await createTestServices();
      const { reviews, jobs, queue, approvals } = t.services;
      const start = 'd'.repeat(40);
      const root = await setup(t, { convergence }, 'topic', {
        checkout: { commit: head, baseCommit: start },
      });
      await reviews.tick();
      if (unreviewed !== 'work') {
        await finish(
          t,
          convergence === 'strict' ? changes : report(head, [finding()])
        );
        await reviews.tick();
        const checked = unreviewed === 'fix' ? 'B1 fixed: a test' : 'done';
        await finish(t, checked, { commit: next, baseCommit: head });
        await reviews.tick();
      }
      if (unreviewed === 'report') {
        // The owner asks for another fix, so no review sees the first one.
        const [request] = await approvals.list({ jobId: root.id });
        assert.match(request.summary, /Incomplete fix report/);
        await approvals.decide(request.id, {
          approve: true,
          reviewChoice: 'another',
          roles: ['owner'],
          by: 'owner',
          via: 'web',
        });
      } else {
        const lease = await queue.lease({ nodeId: 'node' });
        assert.ok(lease);
        await queue.fail(lease.id, lease.leaseToken, {
          retryable: false,
          error: 'blocked: stale base (abc)',
        });
      }
      await reviews.tick();
      const last = 'c'.repeat(40);
      await finish(t, 'B1 fixed: a test', {
        commit: last,
        baseCommit: 'e'.repeat(40),
      });
      await reviews.tick();
      const [review] = await queue.list();
      const saved = await jobs.get(root.id);
      assert.equal(saved.autopilot?.status, 'reviewing');
      assert.equal(review.metadata.reviewCommit, last);
      assert.equal(review.metadata.reviewBase, start);
      assert.ok(review.prompt.includes(` at ${last}.`));
      assert.ok(review.prompt.includes(`Otherwise compare against ${start}.`));
    });
  }
}

/** @param {TestServices} t - Test store
 * @param {string} commit - Current head
 * @param {Finding} issue - Remaining blocker */
async function confirmBlocker(t, commit, issue) {
  await finish(
    t,
    block('vespiary-triage', {
      version: 1,
      head: commit,
      status: 'complete',
      inspected: { ...inspected, sha: commit },
      answers: [
        {
          ...shipAnswer(issue),
          ship: false,
          severity: 'high',
          reachable: 'ordinary single-user flow',
          justification: 'Reproduced on current checkout.',
        },
      ],
    }),
    { baseCommit: commit }
  );
  await t.services.reviews.tick();
}

for (const choice of /** @type {const} */ (['another', 'three'])) {
  it(`honors ${choice} after crossing the convergence soft limit`, async () => {
    await using t = await createTestServices();
    const { jobs, reviews, approvals } = t.services;
    const { root, item } = await startTriage(t);
    const atLimit = await jobs.get(root.id);
    assert.equal(atLimit.autopilot?.status, 'triage');
    await confirmBlocker(t, head, item);
    const grant = choice === 'three' ? 3 : 1;
    for (let index = 0; index <= grant; index++) {
      const commit = String(index + 1).repeat(40);
      const issue = finding({
        location: {
          ...item.location,
          symbol: `site${index}`,
          component: `feature${index}`,
        },
        reproduction: `case ${index}`,
      });
      await finish(t, 'B1 fixed: regression\nChecks: passed', { commit });
      await reviews.tick();
      await finish(t, report(commit, [issue]), { baseCommit: commit });
      await reviews.tick();
      const current = await jobs.get(root.id);
      if (current.autopilot?.status === 'triage') {
        await confirmBlocker(t, commit, issue);
      }
      if (index === 0) {
        const [request] = await approvals.list({ jobId: root.id });
        assert.match(request.summary, /exceeded its soft limit/);
        await approvals.decide(request.id, {
          approve: true,
          reviewChoice: choice,
          roles: ['owner'],
          by: 'owner',
          via: 'web',
        });
        await reviews.tick();
      }
      const saved = await jobs.get(root.id);
      assert.equal(saved.autopilot?.limit, 2 + grant);
      assert.equal(
        saved.autopilot?.status,
        index === grant ? 'needs owner' : 'fixing'
      );
    }
  });
}

it('asks for nothing while the review loop goes on by itself', async () => {
  await using t = await createTestServices();
  const { reviews, queue, eventsLog } = t.services;
  await setup(t, { convergence: 'converge' });
  await reviews.tick();
  await finish(t, report(head, [finding()]));
  await reviews.tick();
  for (const retry of [1, 2, 3]) {
    const fix = await queue.lease({ nodeId: 'node' });
    assert.ok(fix);
    await queue.fail(fix.id, fix.leaseToken, {
      error: 'provider crashed',
      retryable: false,
    });
    await reviews.tick();
    const [latest] = await eventsLog.recent({ types: ['alert'], limit: 1 });
    const open = await eventsLog.recent({ alerts: 'open' });
    if (retry < 3) {
      assert.match(String(latest.data.text), /Scheduled retry/);
      assert.equal(latest.data.severity, 'info');
      assert.equal(latest.data.cta, null);
      assert.deepEqual(open, []);
      t.clock.advance(60_000);
      await reviews.tick();
    } else {
      assert.equal(latest.data.status, 'stuck');
      assert.equal(latest.data.cta, 'Review');
      assert.equal(open.length, 1);
    }
  }
});
