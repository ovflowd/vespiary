import assert from 'node:assert/strict';
import { it } from 'node:test';

import { digest } from '#git/queue/policy.mjs';
import { refOf } from '#services/review/followup-rules.mjs';
import { validateFindings } from '#src/review/contract.mjs';
import { reconcile } from '#src/review/reconcile.mjs';
import {
  block,
  by,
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
 * @param {{review?:Record<string,unknown>, prefix?:string, published?:boolean, setupFindings?:Finding[], afterStart?:()=>Promise<void>}} [options] - Round inputs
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
  if (options.published) {
    const project = await projects.create({
      name: 'review',
      sourceKind: 'git',
      source: 'https://example.org/repo',
      defaultBranch: 'main',
      pushBranches: true,
      providerOverrides: {
        mergeQueue: { enabled: true },
        review: reviewPolicy,
      },
    });
    root = await queue.enqueue(
      { project: project.id, title: 'work', prompt: 'edit' },
      by
    );
    await finish(t, 'done', checkout);
  } else {
    root = await setup(t, reviewPolicy, 'topic', { checkout });
  }
  await settings.update('swarm', { fallbacks: ['claude'] });
  await reviews.tick();
  await finish(t, report(head, [finding(), ...(options.setupFindings ?? [])]));
  await reviews.tick();
  const project = await projects.get(root.projectId, { idOnly: true });
  const mergeSource = options.published ? digest(project.source) : undefined;
  await finish(t, 'B1 fixed: tests/save.test.mjs', {
    commit: next,
    pushed: options.published,
    mergeSource,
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
    mergeSource,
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
 * @returns {string} Completed report */
function opinion(outcome) {
  return block('vespiary-triage', {
    version: 1,
    head: next,
    status: 'complete',
    inspected: { ...inspected, sha: next },
    answers: [
      {
        id: uncertain.id,
        outcome,
        severity: outcome === 'accepted-with-follow-up' ? 'low' : 'medium',
        reachable:
          outcome === 'accepted-with-follow-up'
            ? 'multi-actor race'
            : uncertain.reachable,
        justification: {
          fixed: 'The pinned head returns the expected count.',
          'base-existing': 'The base returns the same wrong count.',
          'accepted-with-follow-up':
            'Two open tabs are needed to see the stale count.',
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
    decision,
    status,
    verdict,
    rule,
    severity,
  ] of /** @type {const} */ ([
    ['fixed', false, false, 'approved', 'APPROVED', 'already-fixed', undefined],
    [
      'base-existing',
      false,
      false,
      'approved',
      'APPROVED',
      'predates-change',
      'medium',
    ],
    [
      'accepted-with-follow-up',
      false,
      false,
      'needs owner',
      'CHANGES REQUESTED',
      'independent-follow-up',
      undefined,
    ],
    [
      'accepted-with-follow-up',
      false,
      true,
      'approved',
      'CHANGES REQUESTED',
      'independent-follow-up',
      'low',
    ],
    [
      'accepted-with-follow-up',
      true,
      false,
      'approved',
      'CHANGES REQUESTED',
      'independent-follow-up',
      'low',
    ],
    [
      'upheld',
      false,
      false,
      'fixing',
      'CHANGES REQUESTED',
      'independent-blocker',
      undefined,
    ],
  ])) {
    await t.test(
      `${outcome}, autoShipWhenTriaged=${autoShipWhenTriaged}, ownerAccepts=${decision}`,
      async () => {
        await using db = await createTestServices();
        const { reviews, jobs, followups, approvals, kv, projects } =
          db.services;
        const id = await verify(db, [uncertain], {
          review: { autoShipWhenTriaged },
          published: decision,
        });
        const rootBefore = await jobs.get(id);
        const project = await projects.get(rootBefore.projectId, {
          idOnly: true,
        });
        await finish(db, opinion(outcome), {
          baseCommit: next,
          mergeSource: decision ? digest(project.source) : undefined,
          model: 'second',
        });
        await reviews.tick();
        if (decision || status === 'needs owner') {
          const [request] = await approvals.list({ jobId: id });
          const { choices } = request.detail;
          assert.ok(Array.isArray(choices) && choices.includes('land'));
          const before = await followups.list(
            { projects: null },
            { limit: 10 }
          );
          assert.equal(before.items.length, 0);
          if (decision) {
            await approvals.decide(request.id, {
              by: 'owner',
              roles: ['owner'],
              via: 'test',
              approve: true,
              reviewChoice: 'land',
            });
            await reviews.tick();
          }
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
  for (const blocking of [false, true]) {
    await t.test(`matching open line, blocking=${blocking}`, async () => {
      await using db = await createTestServices();
      const { followups, jobs } = db.services;
      const first = finding({
        class: 'upgrade-break',
        severity: 'medium',
        origin: 'out-of-scope',
        blocking: false,
      });
      const later = {
        ...first,
        origin: /** @type {const} */ ('pre-existing-in-branch'),
        blocking,
        severity: /** @type {const} */ ('high'),
        suggestion: 'New evidence from the verification report.',
      };
      const scope = { projects: null, private: true };
      /** @type {{ id: string, seenAt: number }[]} */
      const records = [];
      const id = await verify(db, [later], {
        setupFindings: [first],
        prefix: `Follow-up ${refOf(first.id)} open: still reproducible on the reviewed head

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
      assert.equal(record.id, previousRecord.id);
      assert.equal(record.finding.severity, 'high');
      assert.equal(record.finding.suggestion, later.suggestion);
      assert.equal(record.seenAt, previousRecord.seenAt + 1000);
      assert.equal(record.reviewId, round?.reviewId);
      assert.equal(round?.findings?.[0].followupId, record.id);
    });
  }
});
