import assert from 'node:assert/strict';
import { it } from 'node:test';

import { validateFindings } from '#src/review/contract.mjs';
import { reconcile } from '#src/review/reconcile.mjs';
import {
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

import { shipAnswer } from './review-fixture.mjs';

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
 * @returns {Promise<string>} Root id */
async function verify(t, items) {
  const { reviews, settings, queue } = t.services;
  const root = await setup(t, { convergence: 'converge' }, 'topic', {
    checkout: { commit: head, baseCommit: base },
  });
  await settings.update('swarm', { fallbacks: ['claude'] });
  await reviews.tick();
  await finish(t, report(head, [finding()]));
  await reviews.tick();
  await finish(t, 'B1 fixed: tests/save.test.mjs', { commit: next });
  await reviews.tick();
  const [review] = await queue.list();
  assert.match(review.prompt, /reproduce\.mjs/);
  await finish(t, report(next, items), { baseCommit: next, model: 'first' });
  await reviews.tick();
  return root.id;
}

const uncertain = finding({
  ...wrong,
  comparison: { ...comparison, previous: null },
});
const opinion = block('vespiary-triage', {
  version: 1,
  head: next,
  status: 'complete',
  inspected: { ...inspected, sha: next },
  answers: [shipAnswer(uncertain)],
});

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
    await finish(t, opinion, { baseCommit: next, model: 'second' });
    await reviews.tick();
    const root = await jobs.get(id);
    assert.equal(root.autopilot?.status, mixed ? 'fixing' : 'approved');
    const round = root.autopilot?.history?.at(-1);
    assert.equal(round?.findings?.[0].rule, 'independent-follow-up');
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
  await finish(t, opinion, { baseCommit: next, model: 'first' });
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

it('links a moved open follow-up without filing it again', async () => {
  await using t = await createTestServices();
  const { reviews, jobs, followups } = t.services;
  const root = await setup(t, { convergence: 'converge' });
  const outside = finding({
    class: 'upgrade-break',
    origin: 'out-of-scope',
    blocking: false,
  });
  await reviews.tick();
  await finish(t, report(head, [outside, finding()]));
  await reviews.tick();
  await finish(t, 'B1 fixed: tests/save.test.mjs', { commit: next });
  await reviews.tick();
  const moved = finding({
    ...outside,
    origin: 'pre-existing-in-branch',
    blocking: true,
    location: { ...outside.location, line: 40 },
  });
  await finish(t, report(next, [moved]), { baseCommit: next });
  await reviews.tick();
  const saved = await jobs.get(root.id);
  const decision = saved.autopilot?.history?.at(-1)?.findings?.[0];
  assert.equal(decision?.rule, 'tracked-follow-up');
  const { items } = await followups.list(
    { projects: null, private: true },
    { limit: 10 }
  );
  assert.equal(items.length, 1);
  assert.equal(decision?.followupId, items[0].id);
});
