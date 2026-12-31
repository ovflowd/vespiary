import assert from 'node:assert/strict';
import { it } from 'node:test';

import { outcomesOf } from '#services/review/followup-outcomes.mjs';
import { refOf } from '#services/review/followup-rules.mjs';
import { validateFindings } from '#src/review/contract.mjs';
import { classify } from '#src/review/convergence.mjs';
import { reconcile, triageReleaseContext } from '#src/review/reconcile.mjs';
import {
  awaitRetry,
  block,
  finding,
  finish,
  head,
  inspected,
  next,
  paths,
  report,
  setup,
} from '#test/review.mjs';
import { createTestServices } from '#test/services.mjs';

/** @import {Finding} from '#src/review/contract.mjs' */
/** @import {Round} from '#services/review/prompts.mjs' */
/** @import {Job} from '#services/types.d.ts' */
/** @import {TestServices} from '#test/types.d.ts' */

const base = 'c'.repeat(40);
const pins = { head: next, base };

/** @param {string} sha - Revision
 * @param {0|1|null} exit - Focused check result
 * @returns {NonNullable<Finding['comparison']>['head']} Observation */
const run = (sha, exit) => ({
  sha,
  exit,
  output: exit === 0 ? 'ok' : 'wrong quantity',
});

const comparison = {
  command: 'test quantity',
  head: run(next, 1),
  previous: run(head, 1),
  base: run(base, 0),
};
const wrong = finding({
  class: 'wrong-result',
  severity: 'medium',
  origin: 'introduced-by-fix',
  comparison,
});

/** @type {Round} */
const previous = {
  reviewId: 'prior',
  workId: 'work',
  head,
  reviewedSha: head,
  verdict: 'CHANGES REQUESTED',
  blockers: [],
  minors: [],
  findings: [],
};
const history = [{ ...previous, head: 'd'.repeat(40) }, previous];

it('compares pinned outcomes before origin and applies the narrower bar only from round three', () => {
  assert.equal(reconcile(wrong, [previous], pins).blocks, true);
  assert.equal(reconcile(wrong, history, pins).rule, 'late-finding');
  assert.equal(reconcile(wrong, [], pins).blocks, true);
  for (const [changes, rule, blocks] of /** @type {const} */ ([
    [{ head: run(next, 0) }, 'not-reproduced', false],
    [{ previous: run(head, 0) }, 'fix-regression', true],
    [{ previous: run(head, 0), base: run(base, 1) }, 'predates-change', false],
    [{ head: run(base, 0) }, 'inconclusive', true],
    [{ previous: run(next, 1) }, 'inconclusive', true],
    [{ base: run(head, 1) }, 'inconclusive', true],
    [{ head: run(next, null) }, 'inconclusive', true],
    [{ previous: null }, 'inconclusive', true],
  ])) {
    const item = finding({
      ...wrong,
      origin: 'out-of-scope',
      comparison: { ...comparison, ...changes },
    });
    const decision = reconcile(item, history, pins);
    assert.equal(decision.rule, rule);
    assert.equal(decision.blocks, blocks);
  }
  for (const kind of /** @type {const} */ ([
    'data-loss',
    'access-control',
    'draft-loss',
    'upgrade-break',
    'crash-wedge',
    'failing-check',
  ])) {
    assert.equal(
      reconcile(finding({ ...wrong, class: kind }), history, pins).blocks,
      true
    );
  }
  const impact = finding({ ...wrong, class: 'logic', severity: 'high' });
  assert.equal(reconcile(impact, history, pins).rule, 'reproduced-high-impact');
  assert.equal(
    reconcile({ ...impact, reachable: 'admin-only' }, history, pins).blocks,
    false
  );
});

it('links moved and reworded blockers before considering the new labels', () => {
  const past = {
    ...previous,
    findings: [reconcile(wrong, [], pins)],
    responses: [{ id: 'B1', status: 'fixed', detail: 'test quantity' }],
  };
  const moved = finding({
    ...wrong,
    location: { ...wrong.location, line: 200 },
    suggestion: 'Correct the count',
    origin: 'out-of-scope',
  });
  const decision = reconcile(moved, [past], pins);
  assert.equal(decision.linkedReview, past.reviewId);
  assert.equal(decision.rule, 'previous-unfixed');
  const fixed = { ...moved, comparison: { ...comparison, head: run(next, 0) } };
  assert.equal(reconcile(fixed, [past], pins).rule, 'already-fixed');
  assert.equal(
    reconcile(moved, history, { ...pins, followupId: 'open' }).rule,
    'tracked-follow-up'
  );
});

it('applies exclusions and reconciles current evidence before links', async t => {
  const claimedFix = {
    ...previous,
    findings: [reconcile(wrong, [], pins)],
    responses: [{ id: 'B1', status: 'fixed', detail: 'test quantity' }],
  };
  const oldFix = {
    ...previous,
    findings: [{ ...wrong, blocks: false, rule: 'already-fixed' }],
  };
  const noComparison = finding({
    ...wrong,
    comparison: undefined,
    origin: 'pre-existing-in-branch',
    reproduction: null,
  });
  await t.test(
    'first review preserves a link without clearing a current blocker',
    () => {
      const decision = reconcile(noComparison, [], {
        ...pins,
        followupId: 'open',
      });
      assert.equal(decision.rule, 'release-correctness');
      assert.equal(decision.blocks, true);
      assert.equal(decision.followupId, 'open');
    }
  );
  const loss = finding({
    ...noComparison,
    class: 'draft-loss',
    reachable: 'multi-actor race',
  });
  const baseFailure = finding({
    ...noComparison,
    class: 'failing-check',
    blocking: false,
    origin: 'out-of-scope',
    suggestion:
      'The required check fails with the same diagnostic on the target base.',
  });
  for (const [
    label,
    item,
    rounds,
    link,
    rule,
    blocks,
  ] of /** @type {const} */ ([
    [
      'base check without comparison',
      baseFailure,
      [previous],
      undefined,
      'out-of-scope',
      false,
    ],
    [
      'base claim contradicted by comparison',
      { ...baseFailure, comparison },
      [previous],
      undefined,
      'inconclusive',
      true,
    ],
    [
      'draft loss requires two actors',
      loss,
      [previous],
      undefined,
      'concurrent-actors',
      false,
    ],
    [
      'proved regression requires two actors',
      { ...loss, comparison: { ...comparison, previous: run(head, 0) } },
      [previous],
      'open',
      'concurrent-actors',
      false,
    ],
    [
      'carried defect requires two actors',
      { ...wrong, reachable: 'multi-actor race' },
      [claimedFix],
      undefined,
      'concurrent-actors',
      false,
    ],
    [
      'third-round blocker without comparison or reproduction',
      noComparison,
      history,
      undefined,
      'inconclusive',
      true,
    ],
    [
      'third-round blocker with matching previous failure',
      wrong,
      history,
      undefined,
      'late-finding',
      false,
    ],
    [
      'open follow-up with newly reported draft loss',
      finding({ ...noComparison, class: 'draft-loss' }),
      history,
      'open',
      'inconclusive',
      true,
    ],
    [
      'open follow-up with missing previous run',
      { ...wrong, comparison: { ...comparison, previous: null } },
      history,
      'open',
      'inconclusive',
      true,
    ],
    [
      'historically fixed site without current comparison',
      noComparison,
      [oldFix],
      undefined,
      'inconclusive',
      true,
    ],
    [
      'historically fixed site with a passing head run',
      { ...wrong, comparison: { ...comparison, head: run(next, 0) } },
      [oldFix],
      undefined,
      'already-fixed',
      false,
    ],
    [
      'carried blocker with unknown head exit',
      { ...wrong, comparison: { ...comparison, head: run(next, null) } },
      [claimedFix],
      undefined,
      'inconclusive',
      true,
    ],
    [
      'carried blocker with missing base run',
      { ...wrong, comparison: { ...comparison, base: null } },
      [claimedFix],
      undefined,
      'inconclusive',
      true,
    ],
  ])) {
    await t.test(label, () => {
      const decision = reconcile(item, [...rounds], {
        ...pins,
        followupId: link,
      });
      assert.equal(decision.rule, rule);
      assert.equal(decision.blocks, blocks);
      assert.equal(decision.followupId, link);
      if (rounds[0] === oldFix || rounds[0] === claimedFix) {
        assert.equal(decision.linkedReview, previous.reviewId);
      }
    });
  }
});

it('rejects excessive comparison runs', () => {
  const items = Array.from({ length: 5 }, (_, i) =>
    finding({ ...wrong, location: { ...wrong.location, symbol: String(i) } })
  );
  assert.match(
    validateFindings(report(next, items), next, paths, next).reason ?? '',
    /Too many/
  );
});

/** @param {TestServices} t - Test database
 * @param {Finding[]} items - Verification findings
 * @param {{review?:Record<string,unknown>, prefix?:string, setupFindings?:Finding[], initialFinding?:Finding, projectId?:string, fixReport?:string, afterStart?:()=>Promise<void>}} [options] - Round inputs
 * @returns {Promise<string>} Root id */
async function verify(t, items, options = {}) {
  const { reviews, settings, queue, projects } = t.services;
  const reviewPolicy = {
    convergence: 'converge',
    ...options.review,
    autoFix: true,
  };
  const checkout = { commit: head, baseCommit: base };
  let root;
  if (options.projectId) {
    if (options.review) {
      await projects.update(options.projectId, {
        providerOverrides: { review: reviewPolicy },
      });
    }
    root = await queue.enqueue(
      {
        project: options.projectId,
        title: 'work',
        prompt: 'edit',
        branch: 'topic',
      },
      { by: 'tester' }
    );
    await finish(t, 'done', checkout);
  } else {
    root = await setup(t, reviewPolicy, 'topic', { checkout });
  }
  await settings.update('swarm', { fallbacks: ['claude'] });
  await reviews.tick();
  await finish(
    t,
    report(head, [
      options.initialFinding ?? finding(),
      ...(options.setupFindings ?? []),
    ])
  );
  await reviews.tick();
  await finish(t, options.fixReport ?? 'B1 fixed: tests/save.test.mjs', {
    commit: next,
  });
  await reviews.tick();
  const [review] = await queue.list();
  assert.match(review.prompt, /reproduce\.mjs/);
  if (options.review?.autoFix === false) {
    await projects.update(root.projectId, {
      providerOverrides: {
        review: { convergence: 'converge', ...options.review },
      },
    });
  }
  await options.afterStart?.();
  await finish(t, (options.prefix ?? '') + report(next, items), {
    baseCommit: next,
    model: 'first',
  });
  await reviews.tick();
  return root.id;
}

const uncertain = finding({
  ...wrong,
  comparison: { ...comparison, previous: null },
});
/** @param {'fixed'|'base-existing'|'accepted-with-follow-up'|'upheld'} outcome - Opinion
 * @param {Finding} [item] - Finding under review
 * @param {Finding['reachable']} [reachable] - Independently confirmed reachability
 * @returns {string} Completed report */
function opinion(outcome, item = uncertain, reachable) {
  return block('vespiary-triage', {
    version: 1,
    head: next,
    status: 'complete',
    inspected: { ...inspected, sha: next },
    answers: [
      {
        id: item.id,
        outcome,
        severity: outcome === 'accepted-with-follow-up' ? 'low' : 'medium',
        reachable:
          reachable ??
          (outcome === 'accepted-with-follow-up'
            ? 'multi-actor race'
            : item.reachable),
        justification: {
          fixed: 'The pinned head returns the expected count.',
          'base-existing': 'The base returns the same wrong count.',
          'accepted-with-follow-up':
            reachable === 'ordinary single-user flow'
              ? 'One user loses an unsent draft when switching pages.'
              : 'Two open tabs are needed to see the stale value.',
          upheld: 'The pinned head returns the wrong count in one tab.',
        }[outcome],
      },
    ],
  });
}

for (const mixed of [true, false]) {
  it(`asks only about unresolved findings and preserves settled decisions (mixed=${mixed})`, async () => {
    await using t = await createTestServices();
    const { jobs, reviews, queue, approvals } = t.services;
    const regression = finding({
      class: 'logic',
      comparison: { ...comparison, previous: run(head, 0) },
    });
    const id = await verify(t, mixed ? [uncertain, regression] : [uncertain]);
    const [triage] = await queue.list();
    assert.equal(triage.createdBy, 'review-triage');
    assert.ok(!triage.prompt.includes(regression.id));
    await finish(t, opinion('fixed'), { baseCommit: next, model: 'second' });
    await reviews.tick();
    const root = await jobs.get(id);
    assert.equal(root.autopilot?.status, mixed ? 'fixing' : 'approved');
    const round = root.autopilot?.history?.at(-1);
    assert.equal(round?.findings?.[0].rule, 'already-fixed');
    const review = await jobs.get(round?.reviewId ?? '');
    assert.equal(review.metadata.reviewBlocked, mixed);
    const requests = await approvals.list({ jobId: id });
    assert.equal(requests.length, 0);
  });
}
it('raises one request after the same model answers and never retries the opinion', async () => {
  await using t = await createTestServices();
  const { reviews, approvals, jobs } = t.services;
  const id = await verify(t, [uncertain]);
  await finish(t, opinion('fixed'), {
    baseCommit: next,
    model: 'first',
  });
  await reviews.tick();
  await reviews.tick();
  const requests = await approvals.list({ jobId: id });
  assert.equal(requests.length, 1);
  assert.ok(requests[0].detail.recommendation);
  const root = await jobs.get(id);
  assert.equal(root.autopilot?.status, 'needs owner');
});

it('files a new third-round wrong result and approves the pinned review', async () => {
  await using t = await createTestServices();
  const { reviews, jobs, followups, approvals } = t.services;
  const id = await verify(t, [finding({ class: 'upgrade-break', comparison })]);
  const last = 'd'.repeat(40);
  await finish(t, 'B1 fixed: tests/upgrade.test.mjs', { commit: last });
  await reviews.tick();
  const late = finding({
    ...wrong,
    comparison: { ...comparison, head: run(last, 1), previous: run(next, 1) },
  });
  await finish(t, report(last, [late]), { baseCommit: last });
  await reviews.tick();
  const root = await jobs.get(id);
  assert.equal(root.autopilot?.approvedSha, last);
  const { items } = await followups.list(
    { projects: null, private: true },
    { limit: 10 }
  );
  assert.equal(items.length, 1);
  assert.equal(items[0].finding.id, late.id);
  const requests = await approvals.list({ jobId: id });
  assert.equal(requests.length, 0);
});

it('routes scoped opinion outcomes through release and filing policy', async t => {
  for (const [
    outcome,
    autoShipWhenTriaged,
    status,
    verdict,
    rule,
    severity,
  ] of /** @type {const} */ ([
    ['fixed', false, 'approved', 'APPROVED', 'already-fixed', undefined],
    [
      'base-existing',
      false,
      'approved',
      'APPROVED',
      'predates-change',
      'medium',
    ],
    [
      'accepted-with-follow-up',
      false,
      'needs owner',
      'CHANGES REQUESTED',
      'independent-follow-up',
      undefined,
    ],
    [
      'accepted-with-follow-up',
      true,
      'approved',
      'CHANGES REQUESTED',
      'independent-follow-up',
      'low',
    ],
    [
      'upheld',
      false,
      'fixing',
      'CHANGES REQUESTED',
      'independent-blocker',
      undefined,
    ],
  ])) {
    await t.test(
      `${outcome}, autoShipWhenTriaged=${autoShipWhenTriaged}`,
      async () => {
        await using db = await createTestServices();
        const { reviews, jobs, followups, approvals, kv } = db.services;
        const id = await verify(db, [uncertain], {
          review: { autoShipWhenTriaged },
        });
        await finish(db, opinion(outcome), {
          baseCommit: next,
          model: 'second',
        });
        await reviews.tick();
        if (status === 'needs owner') {
          const [request] = await approvals.list({ jobId: id });
          const { choices } = request.detail;
          assert.ok(Array.isArray(choices) && !choices.includes('land'));
          const before = await followups.list(
            { projects: null },
            { limit: 10 }
          );
          assert.equal(before.items.length, 0);
        }
        const root = await jobs.get(id);
        assert.equal(root.autopilot?.status, status);
        const round = root.autopilot?.history?.at(-1);
        const review = await jobs.get(round?.reviewId ?? '');
        assert.equal(review.metadata.verdict, verdict);
        assert.equal(round?.findings?.[0].rule, rule);
        const registry = await followups.list(
          { projects: null },
          { limit: 10 }
        );
        assert.equal(registry.items.length, Number(Boolean(severity)));
        assert.equal(registry.items[0]?.finding.severity, severity);
        if (outcome === 'accepted-with-follow-up') {
          const enrollment = await kv.keys('merge.reviews');
          assert.equal(enrollment.length, 0);
        }
      }
    );
  }
});

it('offers a pinned read-only review when an opinion is unusable and autoFix is disabled', async t => {
  for (const [label, answer, model] of [
    [
      'legacy boolean reply',
      block('vespiary-triage', {
        version: 1,
        head: next,
        status: 'complete',
        inspected: { ...inspected, sha: next },
        answers: [
          {
            id: uncertain.id,
            severity: 'low',
            reachable: 'multi-actor race',
            ship: true,
            justification: 'Two actors.',
          },
        ],
      }),
      'second',
    ],
    ['same model', opinion('fixed'), 'first'],
  ]) {
    await t.test(label, async () => {
      await using db = await createTestServices();
      const { reviews, queue, approvals, jobs } = db.services;
      const id = await verify(db, [uncertain], { review: { autoFix: false } });
      await finish(db, answer, { baseCommit: next, model });
      await reviews.tick();
      const [request] = await approvals.list({ jobId: id });
      assert.deepEqual(request.detail.choices, ['another', 'three', 'cancel']);
      await approvals.decide(request.id, {
        by: 'owner',
        roles: ['owner'],
        via: 'test',
        approve: true,
        reviewChoice: 'another',
      });
      await reviews.tick();
      const [review] = await queue.list({ state: 'queued' });
      assert.equal(review.mode, 'ro');
      assert.equal(review.metadata.reviewCommit, next);
      await finish(db, report(next, []), { baseCommit: next, model: 'second' });
      await reviews.tick();
      const approved = await jobs.get(id);
      assert.equal(approved.autopilot?.approvedSha, next);
    });
  }
});

it('records settled findings and follow-up outcomes before the opinion', async t => {
  for (const [label, answer] of [
    ['unusable opinion', 'incomplete'],
    ['fixed opinion', opinion('fixed')],
  ]) {
    await t.test(label, async () => {
      await using db = await createTestServices();
      const { reviews, followups } = db.services;
      const old = finding({
        class: 'logic',
        origin: 'out-of-scope',
        blocking: false,
      });
      const confirmed = finding({
        class: 'upgrade-break',
        comparison: { ...comparison, base: run(base, 1) },
      });
      const scope = { projects: null, private: true };
      const id = await verify(db, [confirmed, uncertain], {
        setupFindings: [old],
        prefix: `Follow-up ${refOf(old.id)} fixed: passing focused test on the pinned head

`,
      });
      const before = await followups.list(scope, { limit: 10 });
      assert.ok(
        before.items.some(
          row =>
            row.finding.id === confirmed.id && row.rule === 'predates-change'
        )
      );
      const marked = await db.store.get(
        'SELECT job_id FROM review_followups WHERE fingerprint=?',
        [old.id]
      );
      assert.equal(marked?.job_id, id);
      db.clock.advance(1000);
      await finish(db, answer, { baseCommit: next, model: 'second' });
      await reviews.tick();
      const after = await followups.list(scope, { limit: 10 });
      assert.deepEqual(after.items, before.items);
    });
  }
});

it('refreshes linked follow-ups through the deduplicating report path', async t => {
  for (const [symbol, reference, scoped] of /** @type {const} */ ([
    ['save', 'canonical', false],
    ['save.items', 'canonical', false],
    ['save.items', 'alias', false],
    ['save.items', 'canonical', true],
  ])) {
    await t.test(
      `symbol=${symbol}, reference=${reference}, scoped=${scoped}`,
      async () => {
        await using db = await createTestServices();
        const { followups, jobs, reviews } = db.services;
        const first = finding({
          class: 'upgrade-break',
          severity: 'medium',
          origin: 'out-of-scope',
          blocking: false,
        });
        const later = finding({
          ...first,
          location: { ...first.location, symbol },
          origin: 'pre-existing-in-branch',
          blocking: true,
          severity: 'high',
          comparison: scoped ? uncertain.comparison : undefined,
          suggestion: 'New evidence from the verification report.',
        });
        const projectId = await landRegistryFinding(db, first);
        if (symbol === 'save.items') {
          await seedRegistryAlias(db, first.id, later.id, undefined);
        }
        const scope = { projects: null, private: true };
        /** @type {{ id: string, seenAt: number }[]} */
        const records = [];
        const id = await verify(db, [later], {
          projectId,
          prefix: `Follow-up ${refOf(reference === 'canonical' ? first.id : later.id)} open: still reproducible on the reviewed head

`,
          afterStart: async () => {
            const registry = await followups.list(scope, { limit: 10 });
            records.push(...registry.items);
            db.clock.advance(1000);
          },
        });
        const [previousRecord] = records;
        assert.ok(previousRecord);
        const registry = await followups.list(scope, { limit: 10 });
        assert.equal(registry.items.length, 1);
        const [record] = registry.items;
        const saved = await jobs.get(id);
        const round = saved.autopilot?.history?.at(-1);
        assert.equal(round?.findings?.[0].blocks, true);
        assert.equal(record.id, previousRecord.id);
        assert.equal(record.finding.severity, 'high');
        assert.equal(record.finding.suggestion, later.suggestion);
        assert.equal(record.seenAt, previousRecord.seenAt + 1000);
        assert.equal(record.reviewId, round?.reviewId);
        assert.equal(round?.findings?.[0].followupId, record.id);
        if (scoped) {
          await finish(db, opinion('upheld', later), {
            baseCommit: next,
            model: 'second',
          });
          await reviews.tick();
          const settled = await followups.list(scope, { limit: 10 });
          assert.deepEqual(settled.items, registry.items);
        }
      }
    );
  }
});

const differentPass = {
  ...comparison,
  command: 'test empty quantity',
  head: run(next, 0),
};
const retryComparisons = {
  absent: undefined,
  timeout: { ...comparison, head: run(next, null) },
  'wrong pin': { ...comparison, head: run(base, 0) },
  'different pass': differentPass,
};

/** @param {TestServices} db - Series waiting on a pinned retry
 * @param {string} id - Root job ID
 * @returns {Promise<Job>} Pinned review */
async function retryPinned(db, id) {
  const { approvals, reviews, queue } = db.services;
  const [request] = await approvals.list({ jobId: id, state: 'pending' });
  assert.deepEqual(request.detail.choices, ['another', 'three', 'cancel']);
  await approvals.decide(request.id, {
    by: 'owner',
    roles: ['owner'],
    via: 'test',
    approve: true,
    reviewChoice: 'another',
  });
  await reviews.tick();
  const [review] = await queue.list({ state: 'queued' });
  assert.equal(review.mode, 'ro');
  assert.equal(review.metadata.reviewCommit, next);
  return review;
}

it('uses a distinct pre-fix pin on a same-head retry', async t => {
  for (const [label, before, rule] of /** @type {const} */ ([
    ['current pin fails', run(next, 1), 'inconclusive'],
    ['distinct pre-fix pin passes', run(head, 0), 'fix-regression'],
    ['distinct pre-fix pin fails', run(head, 1), 'late-finding'],
  ])) {
    await t.test(label, async () => {
      await using db = await createTestServices();
      const { jobs, queue, reviews } = db.services;
      const id = await verify(db, [uncertain], { review: { autoFix: false } });
      await finish(db, 'incomplete', { baseCommit: next, model: 'second' });
      await reviews.tick();
      const review = await retryPinned(db, id);
      assert.equal(review.metadata.comparisonHead, head);
      assert.ok(
        review.prompt.includes(`previous distinct reviewed head ${head}`)
      );
      const late = finding({
        ...wrong,
        location: { ...wrong.location, symbol: 'total' },
        comparison: { ...comparison, previous: before },
      });
      await finish(db, report(next, [late]), {
        baseCommit: next,
        model: 'first',
      });
      await reviews.tick();
      const root = await jobs.get(id);
      const latest = root.autopilot?.history?.at(-1);
      const saved = await jobs.get(review.id);
      assert.equal(latest?.findings?.[0].rule, rule);
      assert.equal(saved.metadata.reviewBlocked, rule !== 'late-finding');
      assert.equal(
        root.autopilot?.approvedSha,
        rule === 'late-finding' ? next : undefined
      );
      if (rule === 'inconclusive') {
        const [triage] = await queue.list({ state: 'queued' });
        assert.ok(
          triage.prompt.includes(`previous distinct reviewed head (${head})`)
        );
      }
    });
  }
});

it('keeps unresolved evidence through pinned retries', async t => {
  for (const [symbol, retries] of /** @type {const} */ ([
    ['save', ['absent']],
    ['movedSave', ['absent']],
    ['save', ['timeout', 'absent']],
    ['save', ['wrong pin', 'timeout', 'absent']],
    ['save', ['different pass', 'absent']],
  ])) {
    await t.test(
      `symbol=${symbol}, comparisons=${retries.join(' → ')}`,
      async () => {
        await using db = await createTestServices();
        const { approvals, jobs, queue, reviews } = db.services;
        const id = await verify(db, [uncertain], {
          review: { autoFix: false },
        });
        /** @type {Finding['comparison']} */
        let earlierPass;
        for (const retry of retries) {
          const fresh = retryComparisons[retry];
          await finish(db, 'incomplete', { baseCommit: next, model: 'second' });
          await reviews.tick();
          const before = await jobs.get(id);
          assert.ok(before.autopilot?.history?.length);
          const previousReview = before.autopilot.history.at(-1)?.reviewId;
          const review = await retryPinned(db, id);
          const repeated = finding({
            ...uncertain,
            location: { ...uncertain.location, symbol },
            origin: 'previous-unfixed',
            comparison: fresh,
          });
          await finish(db, report(next, [repeated]), {
            baseCommit: next,
            model: 'first',
          });
          await reviews.tick();
          const after = await jobs.get(id);
          const latest = after.autopilot?.history?.at(-1);
          assert.ok(latest?.findings);
          const [recorded] = latest.findings;
          assert.equal(recorded.rule, 'inconclusive');
          assert.equal(recorded.linkedReview, previousReview);
          assert.deepEqual(recorded.comparison, fresh);
          assert.deepEqual(recorded.priorComparison, uncertain.comparison);
          assert.deepEqual(recorded.priorPassingComparison, earlierPass);
          const [triage] = await queue.list({ state: 'queued' });
          assert.ok(
            triage.prompt.includes(
              `"priorComparison":${JSON.stringify(uncertain.comparison)}`
            )
          );
          assert.equal(
            triage.prompt.includes('"priorPassingComparison"'),
            Boolean(earlierPass)
          );
          if (retry === 'different pass') {
            earlierPass = fresh;
          }
          assert.equal(latest.reviewId, review.id);
        }
        await finish(db, 'incomplete', { baseCommit: next, model: 'second' });
        await reviews.tick();
        const after = await jobs.get(id);
        const latest = after.autopilot?.history?.at(-1);
        assert.ok(latest);
        const [request] = await approvals.list({ jobId: id, state: 'pending' });
        assert.ok(request.detail.uncertain);
        assert.equal(request.detail.reviewId, latest.reviewId);
        assert.deepEqual(request.detail.uncertain, latest.findings);
        assert.deepEqual(
          request.detail.uncertain[0].priorComparison,
          uncertain.comparison
        );
        assert.deepEqual(
          request.detail.uncertain[0].priorPassingComparison,
          earlierPass
        );
        assert.deepEqual(request.detail.choices, [
          'another',
          'three',
          'cancel',
        ]);
      }
    );
  }
});

/** @param {TestServices} db - Review store
 * @param {Finding} item - Finding to triage
 * @param {Finding['reachable']} reachable - Independent reachability
 * @returns {Promise<string>} Root job ID */
async function finishBooleanTriage(db, item, reachable) {
  const { settings, reviews } = db.services;
  const root = await setup(db, {
    autoShipWhenTriaged: true,
    convergence: 'converge',
    maxRounds: 1,
    softLimit: 1,
  });
  await settings.update('swarm', { fallbacks: ['claude'] });
  await reviews.tick();
  await finish(db, report(head, [{ ...item, comparison: undefined }]), {
    baseCommit: head,
    model: 'first',
  });
  await reviews.tick();
  await finish(
    db,
    block('vespiary-triage', {
      version: 1,
      head,
      status: 'complete',
      inspected,
      answers: [
        {
          id: item.id,
          ship: true,
          severity: 'low',
          reachable,
          justification:
            reachable === 'multi-actor race'
              ? 'Losing the draft takes simultaneous edits.'
              : 'One user loses an unsent draft when switching pages.',
        },
      ],
    }),
    { baseCommit: head, model: 'second' }
  );
  return root.id;
}

it('checks independently confirmed draft-loss reachability before accepting triage', async t => {
  for (const protocol of ['scoped', 'boolean']) {
    for (const reachable of /** @type {const} */ ([
      'ordinary single-user flow',
      'multi-actor race',
    ])) {
      await t.test(`protocol=${protocol}, reachable=${reachable}`, async () => {
        await using db = await createTestServices();
        const { approvals, jobs, reviews, followups } = db.services;
        const policy = { autoShipWhenTriaged: true };
        const item = finding({ ...uncertain, class: 'draft-loss' });
        const scoped = protocol === 'scoped';
        let id;
        if (scoped) {
          id = await verify(db, [item], { review: policy });
          await finish(
            db,
            opinion('accepted-with-follow-up', item, reachable),
            {
              baseCommit: next,
              model: 'second',
            }
          );
        } else {
          id = await finishBooleanTriage(db, item, reachable);
        }
        await reviews.tick();
        const root = await jobs.get(id);
        assert.ok(root.autopilot);
        const ordinary = reachable === 'ordinary single-user flow';
        const pin = scoped ? next : head;
        assert.equal(root.autopilot.approvedSha, ordinary ? undefined : pin);
        if (scoped && ordinary) {
          assert.equal(
            root.autopilot.history?.at(-1)?.findings?.[0].rule,
            'independent-blocker'
          );
        }
        const { items } = await followups.list(
          { projects: null },
          { limit: 10 }
        );
        assert.equal(items.length, ordinary ? 0 : 1);
        const pending = await approvals.list({
          jobId: id,
          state: 'pending',
        });
        if (!scoped && ordinary) {
          assert.equal(pending.length, 1);
        }
        for (const request of pending) {
          const { choices } = request.detail;
          assert.ok(
            !ordinary || (Array.isArray(choices) && !choices.includes('land'))
          );
        }
      });
    }
  }
});

it('keeps reproduced release blockers through both triage protocols', async t => {
  for (const [
    protocol,
    kind,
    severity,
    retries,
    retryClass,
  ] of /** @type {const} */ ([
    ['scoped', 'logic', 'high'],
    ['scoped', 'wrong-result', 'medium'],
    ['scoped', 'decision-violation', 'medium'],
    ['scoped', 'wrong-result', 'high'],
    ['scoped', 'wrong-result', 'high', ['timeout']],
    ['scoped', 'wrong-result', 'high', ['wrong pin']],
    ['scoped', 'wrong-result', 'high', ['different pass']],
    ['scoped', 'wrong-result', 'medium', ['different pass']],
    ['scoped', 'decision-violation', 'medium', ['different pass']],
    ['scoped', 'decision-violation', 'medium', ['different pass', 'absent']],
    ['scoped', 'wrong-result', 'medium', ['different pass'], 'logic'],
    ['scoped', 'decision-violation', 'medium', ['different pass'], 'logic'],
    ['boolean', 'wrong-result', 'medium'],
    ['boolean', 'decision-violation', 'medium'],
    ['boolean', 'wrong-result', 'high'],
  ])) {
    await t.test(
      `protocol=${protocol}, class=${kind}, severity=${severity}, retry=${retries?.join(' → ') ?? 'none'}${retryClass ? `, retry class=${retryClass}` : ''}`,
      async () => {
        await using db = await createTestServices();
        const { approvals, reviews, jobs, queue, followups } = db.services;
        const scoped = protocol === 'scoped';
        const item = finding({
          ...uncertain,
          class: kind,
          origin: 'pre-existing-in-branch',
          comparison: scoped ? uncertain.comparison : undefined,
        });
        const id = await verify(db, [item], {
          review: {
            autoShipWhenTriaged: true,
            softLimit: 2,
            autoFix: !retries,
          },
        });
        let repeated = item;
        for (const retry of retries ?? []) {
          await finish(db, 'incomplete', { baseCommit: next, model: 'second' });
          await reviews.tick();
          await retryPinned(db, id);
          repeated = finding({
            ...item,
            ...(retryClass && {
              class: retryClass,
              origin: 'previous-unfixed',
            }),
            comparison: retryComparisons[retry],
          });
          await finish(db, report(next, [repeated]), {
            baseCommit: next,
            model: 'first',
          });
          await reviews.tick();
        }
        const [triage] = await queue.list({ state: 'queued' });
        assert.equal(triage.createdBy, 'review-triage');
        await finish(
          db,
          block('vespiary-triage', {
            version: 1,
            head: next,
            status: 'complete',
            inspected: { ...inspected, sha: next },
            answers: [
              {
                id: repeated.id,
                ...(scoped
                  ? { outcome: 'accepted-with-follow-up' }
                  : { ship: true }),
                severity,
                reachable: 'ordinary single-user flow',
                justification:
                  'The original quantity check still fails: saving two items returns one in a single tab.',
              },
            ],
          }),
          { baseCommit: next, model: 'second' }
        );
        await reviews.tick();
        const root = await jobs.get(id);
        const { autopilot } = root;
        assert.ok(autopilot?.history);
        assert.equal(autopilot.approvedSha, undefined);
        const round = autopilot.history.at(-1);
        assert.ok(round?.findings);
        const [recorded] = round.findings;
        assert.equal(recorded.blocks, true);
        assert.equal(recorded.class, repeated.class);
        if (retryClass) {
          const prior = autopilot.history.at(-2);
          assert.ok(prior);
          assert.equal(recorded.linkedReview, prior.reviewId);
          assert.deepEqual(recorded.priorComparison, item.comparison);
          const [request] = await approvals.list({
            jobId: id,
            state: 'pending',
          });
          const { choices } = request.detail;
          assert.ok(Array.isArray(choices));
          assert.ok(!choices.includes('land'));
        }
        if (scoped) {
          assert.equal(recorded.rule, 'independent-blocker');
        }
        const { items } = await followups.list(
          { projects: null },
          { limit: 10 }
        );
        assert.equal(items.length, 0);
      }
    );
  }
});

/** Verify the same follow-up again on the final pin after another blocker was fixed.
 * @param {TestServices} db - A series with a verified but unlanded fix
 * @param {string} id - Review series
 * @param {string} fingerprint - Follow-up finding id
 * @param {Finding} item - Finding reported again
 * @returns {Promise<string>} The new verified head */
async function verifyAssignedFix(db, id, fingerprint, item) {
  const { reviews } = db.services;
  const assigned = await db.store.get(
    'SELECT job_id, evidence FROM review_followups WHERE fingerprint=?',
    [fingerprint]
  );
  assert.equal(assigned?.job_id, id);
  assert.match(String(assigned?.evidence), /: ok$/);
  const finalHead = 'd'.repeat(40);
  await finish(db, 'B1 fixed: tests/upgrade.test.mjs', { commit: finalHead });
  await reviews.tick();
  const repeated = {
    ...item,
    comparison: {
      ...comparison,
      head: { ...run(finalHead, 0), output: 'latest pass' },
    },
  };
  await finish(db, report(finalHead, [repeated]), { baseCommit: finalHead });
  await reviews.tick();
  return finalHead;
}

/** File a finding in a separate series on the same project.
 * @param {TestServices} db - Test store
 * @param {Finding} item - Base-existing finding to file
 * @returns {Promise<string>} Project with a visible registry card */
async function landRegistryFinding(db, item) {
  const { audit, reviews } = db.services;
  const earlier = await setup(
    db,
    { convergence: 'converge', autoFix: true },
    'earlier'
  );
  await reviews.tick();
  await finish(db, report(head, [item]));
  await reviews.tick();
  await audit.record({
    actor: 'merge-queue',
    via: 'merge-queue',
    action: 'merge.landed',
    target: earlier.id,
  });
  return earlier.projectId;
}

/** Seed an established alias with the requested registry visibility.
 * @param {TestServices} db - Test store
 * @param {string} canonical - Canonical finding fingerprint
 * @param {string} alias - Alias fingerprint
 * @param {string|undefined} excluded - Why the alias should not link */
async function seedRegistryAlias(db, canonical, alias, excluded) {
  await db.store.run(
    `INSERT INTO review_followup_aliases (project_id,source_digest,fingerprint,followup_id)
       SELECT project_id,COALESCE(?,source_digest),?,id FROM review_followups WHERE fingerprint=?`,
    [excluded === 'old source' ? 'other-source' : null, alias, canonical]
  );
  if (excluded === 'private' || excluded === 'unlanded') {
    await db.store.run(
      'UPDATE review_followups SET private_context=?,landed=? WHERE fingerprint=?',
      [
        Number(excluded === 'private'),
        Number(excluded !== 'unlanded'),
        canonical,
      ]
    );
  }
}

/** Prepare the alias and card visibility for a verification case.
 * @param {TestServices} db - Test store
 * @param {string} canonical - Canonical finding fingerprint
 * @param {string} alias - Alias fingerprint
 * @param {{firstTime:boolean,excluded?:string}} options - Alias state and why it may not link */
async function prepareRegistryAlias(
  db,
  canonical,
  alias,
  { firstTime, excluded }
) {
  if (!firstTime) {
    await seedRegistryAlias(db, canonical, alias, excluded);
  } else if (excluded === 'private') {
    await db.store.run(
      'UPDATE review_followups SET private_context=1 WHERE fingerprint=?',
      [canonical]
    );
  }
}

/** Check the canonical card before and after the reviewed work lands.
 * @param {TestServices} db - Test store
 * @param {Round} round - Final review
 * @param {{id:string,canonical:string,finalHead:string,detail:string|null,excluded?:string}} expected - Landing and evidence to verify */
async function assertRegistryLanding(
  db,
  round,
  { id, canonical, finalHead, detail, excluded }
) {
  const { audit, followups } = db.services;
  assert.ok(round.findings);
  const [recorded] = round.findings;
  assert.equal(recorded.rule, excluded ? 'not-reproduced' : 'already-fixed');
  const before = await db.store.get(
    'SELECT id, job_id, evidence, dismissed_at, review_outcomes FROM review_followups WHERE fingerprint=?',
    [canonical]
  );
  assert.ok(before);
  if (excluded) {
    assert.equal(recorded.followupId, undefined);
    assert.equal(before.dismissed_at, null);
    assert.notEqual(outcomesOf(before)[id]?.status, 'fixed');
    return;
  }
  assert.equal(recorded.followupId, before.id);
  assert.equal(before.job_id, id);
  assert.equal(before.evidence, detail);
  assert.equal(before.dismissed_at, null);
  assert.deepEqual(outcomesOf(before)[id], {
    status: 'fixed',
    detail,
    workId: round.workId,
    head: finalHead,
  });
  await audit.record({
    actor: 'merge-queue',
    via: 'merge-queue',
    action: 'merge.landed',
    target: round.workId,
  });
  db.clock.advance(120_000);
  await followups.tick();
  const closed = await db.store.get(
    'SELECT dismissed_at, dismissal_reason FROM review_followups WHERE fingerprint=?',
    [canonical]
  );
  assert.ok(closed?.dismissed_at);
  assert.equal(closed.dismissal_reason, `Fixed by “work”. ${detail}`);
}

/** Build canonical and verification reports for the requested registry case.
 * @param {string} source - Evidence and whether the alias already exists
 * @returns {{first:Finding,item:Finding,focused:boolean,alias:boolean,firstTime:boolean}} Findings and match type */
function registryReports(source) {
  const firstTime = source.includes('first-time');
  const reproduction = firstTime
    ? 'Saving two items returns a count of one.'
    : wrong.reproduction;
  const first = finding({
    ...wrong,
    reproduction,
    comparison: undefined,
    origin: 'out-of-scope',
    severity: 'high',
    blocking: false,
  });
  const focused = !source.includes('independent opinion');
  const alias = source.includes('alias');
  const item = finding({
    ...(focused
      ? {
          ...wrong,
          comparison: { ...comparison, head: run(next, 0) },
        }
      : uncertain),
    ...(source.includes('without comparison') && { comparison: undefined }),
    reproduction,
    location: { ...wrong.location, symbol: alias ? 'save.items' : 'save' },
  });
  return { first, item, focused, alias, firstTime };
}

it('closes linked verified fixes on landing with privacy-aware evidence', async t => {
  for (const [source, hidden, detail, excluded] of /** @type {const} */ ([
    [
      'focused reproduction',
      false,
      'Focused reproduction passed on the reviewed head: ok',
    ],
    [
      'independent opinion',
      false,
      'The pinned head returns the expected count.',
    ],
    ['independent opinion', true, 'A later review says so.'],
    [
      'landed registry only',
      false,
      'Focused reproduction passed on the reviewed head: ok',
    ],
    [
      'landed registry alias',
      false,
      'Focused reproduction passed on the reviewed head: ok',
    ],
    [
      'landed registry first-time alias',
      false,
      'Focused reproduction passed on the reviewed head: ok',
    ],
    [
      'landed registry first-time alias, independent opinion',
      false,
      'The pinned head returns the expected count.',
    ],
    [
      'landed registry first-time alias, independent opinion without comparison',
      false,
      'The pinned head returns the expected count.',
    ],
    [
      'landed registry alias, independent opinion',
      false,
      'The pinned head returns the expected count.',
    ],
    ['landed registry alias, private card', false, null, 'private'],
    ['landed registry first-time alias, private card', false, null, 'private'],
    ['landed registry alias, old source', false, null, 'old source'],
    ['landed registry alias, unlanded card', false, null, 'unlanded'],
    [
      'registry already assigned',
      false,
      'Focused reproduction passed on the reviewed head: latest pass',
    ],
  ])) {
    await t.test(`source=${source}, private=${hidden}`, async () => {
      await using db = await createTestServices();
      const { reviews, jobs, queue } = db.services;
      const { first, item, focused, alias, firstTime } =
        registryReports(source);
      const crossSeries =
        source.startsWith('landed registry') ||
        source === 'registry already assigned';
      const later = source === 'registry already assigned';
      let projectId;
      if (crossSeries) {
        projectId = await landRegistryFinding(db, first);
      }
      if (alias) {
        await prepareRegistryAlias(db, first.id, item.id, {
          firstTime,
          excluded,
        });
      }
      const blocker = finding({ class: 'upgrade-break' });
      const prefix =
        crossSeries || focused
          ? `Follow-up ${refOf(first.id)} fixed: passing focused test\n\n`
          : `Follow-up ${refOf(first.id)} open: still reproducible on the reviewed head\n\n`;
      const id = await verify(db, later ? [item, blocker] : [item], {
        projectId,
        setupFindings: crossSeries ? [] : [first],
        prefix: excluded ? '' : prefix,
      });
      let finalHead = next;
      if (later) {
        finalHead = await verifyAssignedFix(db, id, first.id, item);
      }
      if (!focused) {
        if (hidden) {
          const [triage] = await queue.list({ state: 'queued' });
          await db.store.run(
            'INSERT INTO job_personal_context VALUES (?,?,?)',
            [triage.id, 'private-reviewer', 1]
          );
        }
        await finish(db, opinion('fixed', item), {
          baseCommit: next,
          model: 'second',
        });
        await reviews.tick();
      }
      const root = await jobs.get(id);
      assert.ok(root.autopilot);
      assert.equal(root.autopilot.approvedSha, finalHead);
      const round = root.autopilot.history?.at(-1);
      assert.ok(round?.findings);
      const [recorded] = round.findings;
      assert.equal(
        Boolean(recorded.linkedReview),
        !source.startsWith('landed registry')
      );
      await assertRegistryLanding(db, round, {
        id,
        canonical: first.id,
        finalHead,
        detail,
        excluded,
      });
    });
  }
});

/** Check historical matching and release classes before independent triage.
 * @param {Round[]} rounds - Review history before triage
 * @param {{original:Finding,repeated:Finding,distractor:Finding,other?:Finding}} items - Reported findings
 */
function assertCarriedBlocker(
  rounds,
  { original, repeated, distractor, other }
) {
  const [prior] = rounds;
  const round = rounds.at(-1);
  const linked = round?.findings?.[0];
  assert.ok(round && linked);
  assert.equal(linked.linkedReview, prior.reviewId);
  assert.equal(linked.linkedFinding, other ? undefined : original.id);
  assert.equal(
    classify(repeated, false, prior.findings ?? []).rule,
    other ? 'inconclusive' : 'previous-unfixed'
  );
  const expected = new Set([original.class, repeated.class]);
  const links = [linked.linkedFinding, undefined];
  if (other) {
    expected.add(other.class);
    links.push(distractor.id, original.id);
    const passing = {
      ...repeated,
      comparison: { ...comparison, head: run(next, 0) },
    };
    assert.equal(reconcile(passing, [prior], pins).rule, 'inconclusive');
    const exact = reconcile(original, [prior], pins);
    assert.equal(exact.linkedFinding, original.id);
  }
  for (const linkedFinding of links) {
    assert.deepEqual(
      triageReleaseContext({ ...linked, linkedFinding }, round, rounds).classes,
      expected
    );
  }
}

it('carries a relabeled blocker across reviewed heads', async t => {
  for (const [kind, order, otherClass] of /** @type {const} */ ([
    ['draft-loss', 'closePage first', null],
    ['data-loss', 'switchPage first', null],
    ['draft-loss', 'closePage first', 'decision-violation'],
    ['draft-loss', 'switchPage first', 'wrong-result'],
  ])) {
    await t.test(
      `prior class=${kind}, current class=logic, order=${order}, other same-symbol class=${otherClass}`,
      async () => {
        await using db = await createTestServices();
        const { jobs, reviews } = db.services;
        const original = finding({
          class: kind,
          location: { ...wrong.location, symbol: 'switchPage' },
        });
        const repeated = finding({
          ...uncertain,
          class: 'logic',
          origin: 'previous-unfixed',
          location: original.location,
        });
        const distractor = finding({
          class: 'logic',
          location: { ...wrong.location, symbol: 'closePage' },
        });
        const other = otherClass
          ? finding({ class: otherClass, location: original.location })
          : undefined;
        const prior =
          order === 'closePage first'
            ? [distractor, original]
            : [original, distractor];
        if (other) {
          prior.push(other);
        }
        const [initialFinding, ...setupFindings] = prior;
        const id = await verify(db, [repeated], {
          review: { autoShipWhenTriaged: true },
          initialFinding,
          setupFindings,
          fixReport: prior
            .map(
              (item, index) =>
                `B${index + 1} fixed: tests/${item.location.symbol}.test.mjs`
            )
            .join('\n'),
        });
        const pending = await jobs.get(id);
        const rounds = pending.autopilot?.history;
        assert.ok(rounds);
        assertCarriedBlocker(rounds, { original, repeated, distractor, other });
        await finish(
          db,
          opinion('accepted-with-follow-up', repeated, repeated.reachable),
          {
            baseCommit: next,
            model: 'second',
          }
        );
        await reviews.tick();
        const saved = await jobs.get(id);
        assert.equal(saved.autopilot?.approvedSha, undefined);
        assert.equal(
          saved.autopilot?.history?.at(-1)?.findings?.[0].rule,
          'independent-blocker'
        );
      }
    );
  }
});

it('enforces independently reproduced round-two defects', async t => {
  for (const [kind, label, observation, relabeled] of /** @type {const} */ ([
    ['wrong-result', 'timeout', run(next, null), false],
    ['decision-violation', 'unpinned', run(base, 0), false],
    ['wrong-result', 'one-item pass', run(next, 0), true],
    ['decision-violation', 'one-item pass', run(next, 0), true],
    ['wrong-result', 'no comparison', undefined, false],
  ])) {
    await t.test(
      `class=${kind}, head=${label}, relabeled=${relabeled}`,
      async () => {
        await using db = await createTestServices();
        const { jobs, reviews } = db.services;
        const scoped = Boolean(observation);
        const item = finding({
          ...uncertain,
          class: relabeled ? 'logic' : kind,
          origin: relabeled ? 'previous-unfixed' : 'pre-existing-in-branch',
          severity: scoped ? 'medium' : 'high',
          reproduction: null,
          comparison: observation
            ? { ...comparison, head: observation }
            : undefined,
        });
        const id = await verify(db, [item], {
          review: { autoShipWhenTriaged: true, softLimit: 2 },
          initialFinding: relabeled
            ? finding({ ...item, class: kind })
            : undefined,
        });
        const reproduction =
          'On the pinned head, save two items in one tab. Expected two saved items, observed one.';
        await finish(
          db,
          block('vespiary-triage', {
            version: 1,
            head: next,
            status: 'complete',
            inspected: { ...inspected, sha: next },
            answers: [
              {
                id: item.id,
                ...(scoped
                  ? { outcome: 'accepted-with-follow-up' }
                  : { ship: true }),
                severity: 'medium',
                reachable: 'ordinary single-user flow',
                justification: 'The result only affects multiple saved items.',
                reproduction,
              },
            ],
          }),
          { baseCommit: next, model: 'second' }
        );
        await reviews.tick();
        const saved = await jobs.get(id);
        assert.equal(saved.autopilot?.approvedSha, undefined);
        const last = saved.autopilot?.history?.at(-1);
        assert.ok(last?.findings && last.triage?.answers);
        assert.equal(
          last.findings[0].rule,
          scoped ? 'independent-blocker' : 'high-impact-ordinary-flow'
        );
        const answer = last.triage.answers[0];
        assert.equal(answer.reproduction, reproduction);
      }
    );
  }
});

it('requires an opinion for conflicting pinned outcomes after retry', async t => {
  for (const [role, evidence] of /** @type {const} */ ([
    ['base', 'exit'],
    ['head', 'exit'],
    ['head', 'diagnostic'],
    ['base', 'diagnostic'],
    ['previous', 'diagnostic'],
  ])) {
    const sameExit = evidence === 'diagnostic';
    const initial = {
      ...comparison,
      previous: role === 'previous' ? run(head, 1) : null,
      base: run(base, sameExit && role !== 'previous' ? 1 : 0),
    };
    if (sameExit) {
      const observation = initial[role];
      assert.ok(observation);
      initial[role] = { ...observation, output: 'expected 2 got 1' };
    }
    const pin = { head: next, base, previous: head }[role];
    await t.test(`role=${role}, conflict=${evidence}`, async () => {
      await using db = await createTestServices();
      const { jobs, queue, reviews } = db.services;
      const id = await verify(
        db,
        [finding({ ...uncertain, comparison: initial })],
        {
          review: { autoFix: false },
        }
      );
      await finish(db, 'incomplete', { baseCommit: next, model: 'second' });
      await reviews.tick();
      await retryPinned(db, id);
      const repeated = finding({
        ...uncertain,
        comparison: {
          ...initial,
          command: sameExit ? initial.command : 'test saved quantity',
          [role]: run(pin, !sameExit && role === 'head' ? 0 : 1),
        },
      });
      await finish(db, report(next, [repeated]), {
        baseCommit: next,
        model: 'first',
      });
      await reviews.tick();
      const saved = await jobs.get(id);
      assert.equal(saved.autopilot?.approvedSha, undefined);
      const findingDecision = saved.autopilot?.history?.at(-1)?.findings?.[0];
      assert.equal(findingDecision?.rule, 'inconclusive');
      assert.deepEqual(findingDecision.priorComparison, initial);
      const [triage] = await queue.list({ state: 'queued' });
      assert.equal(triage.createdBy, 'review-triage');
    });
  }
});

it('asks before closing a card with an explicit open outcome', async t => {
  for (const [reference, outcome] of /** @type {const} */ ([
    ['canonical', 'accepted-with-follow-up'],
    ['registered alias', 'fixed'],
    ['first-time alias', 'accepted-with-follow-up'],
    ['first-time alias', 'fixed'],
  ])) {
    await t.test(`reference=${reference}, opinion=${outcome}`, async () => {
      await using db = await createTestServices();
      const { audit, followups, jobs, queue, reviews } = db.services;
      const { first, item } = registryReports(
        `landed registry ${reference === 'first-time alias' ? 'first-time ' : ''}alias`
      );
      assert.ok(item.comparison);
      item.comparison = { ...item.comparison, previous: null, base: null };
      const projectId = await landRegistryFinding(db, first);
      if (reference !== 'first-time alias') {
        await seedRegistryAlias(db, first.id, item.id, undefined);
      }
      const ref = refOf(reference === 'canonical' ? first.id : item.id);
      const id = await verify(db, [item], {
        projectId,
        prefix: `Follow-up ${ref} open: saving two items still returns one\n\n`,
        review: { autoShipWhenTriaged: true },
      });
      const pending = await jobs.get(id);
      assert.equal(pending.autopilot?.approvedSha, undefined);
      const pendingRound = pending.autopilot?.history?.at(-1);
      assert.ok(pendingRound?.findings && pendingRound.filed);
      assert.equal(pendingRound.findings[0].rule, 'inconclusive');
      const [triage] = await queue.list({ state: 'queued' });
      assert.equal(triage.createdBy, 'review-triage');
      assert.ok(triage.prompt.includes('saving two items still returns one'));
      const before = await db.store.get(
        'SELECT * FROM review_followups WHERE fingerprint=?',
        [first.id]
      );
      assert.ok(before);
      assert.equal(pendingRound.filed[item.id], before.id);
      assert.equal(outcomesOf(before)[id]?.status, 'open');

      await finish(db, opinion(outcome, item), {
        baseCommit: next,
        model: 'second',
      });
      await reviews.tick();
      const saved = await jobs.get(id);
      assert.equal(saved.autopilot?.approvedSha, next);
      const round = saved.autopilot?.history?.at(-1);
      assert.ok(round);
      await audit.record({
        actor: 'merge-queue',
        via: 'merge-queue',
        action: 'merge.landed',
        target: round.workId,
      });
      db.clock.advance(120_000);
      await followups.tick();
      const after = await db.store.get(
        'SELECT * FROM review_followups WHERE id=?',
        [before.id]
      );
      assert.ok(after);
      const fixed = outcome === 'fixed';
      assert.equal(outcomesOf(after)[id]?.status, fixed ? 'fixed' : 'open');
      assert.equal(after.dismissed_at !== null, fixed);
    });
  }
});

it('enforces a verified regression when scoped triage confirms the defect', async t => {
  for (const exit of /** @type {const} */ ([0, 1])) {
    await t.test(
      `head exit=1, previous exit=${exit}, base exit=0`,
      async () => {
        await using db = await createTestServices();
        const { jobs, reviews } = db.services;
        const item = finding({
          ...wrong,
          class: 'logic',
          blocking: false,
          origin: 'out-of-scope',
          comparison: { ...comparison, previous: run(head, exit) },
        });
        const id = await verify(db, [item], {
          review: { autoShipWhenTriaged: true },
        });
        const corroboration = opinion(
          'accepted-with-follow-up',
          item,
          item.reachable
        ).replace(
          'One user loses an unsent draft when switching pages.',
          'Saving two items still returns one on the reviewed head.'
        );
        await finish(db, corroboration, { baseCommit: next, model: 'second' });
        await reviews.tick();
        const saved = await jobs.get(id);
        assert.equal(
          saved.autopilot?.approvedSha,
          exit === 0 ? undefined : next
        );
        assert.equal(
          saved.autopilot?.history?.at(-1)?.findings?.[0].rule,
          exit === 0 ? 'independent-blocker' : 'independent-follow-up'
        );
      }
    );
  }
});

it('asks the owner when no independent reviewer remains after a decline', async t => {
  for (const [label, observation] of /** @type {const} */ ([
    ['previous unavailable', uncertain.comparison],
    ['head timed out', { ...comparison, head: run(next, null) }],
  ])) {
    await t.test(label, async () => {
      await using db = await createTestServices();
      const { approvals, jobs, queue, reviews } = db.services;
      const item = finding({ ...uncertain, comparison: observation });
      const id = await verify(db, [item], {
        review: { autoFix: false },
        afterStart: async () => {
          const declined = await finish(db, 'I decline this review.', {
            baseCommit: next,
          });
          assert.equal(declined.provider, 'codex');
          await reviews.tick();
          await awaitRetry(db, 15_000);
          const [replacement] = await queue.list({ state: 'queued' });
          assert.equal(replacement.provider, 'claude');
        },
      });
      await reviews.tick();
      const saved = await jobs.get(id);
      assert.equal(saved.autopilot?.status, 'needs owner');
      const requests = await approvals.list({ jobId: id, state: 'pending' });
      assert.equal(requests.length, 1);
      assert.deepEqual(
        requests[0].detail.uncertain,
        saved.autopilot.history?.at(-1)?.findings
      );
    });
  }
});
