import assert from 'node:assert/strict';
import { it } from 'node:test';

import { invalid } from '#core/errors.mjs';
import {
  by,
  changes,
  finding as reportedFinding,
  finish,
  head,
  next,
  report,
  setup,
} from '#test/review.mjs';
import { createTestServices } from '#test/services.mjs';

import { notifications } from '../notifications.mjs';
import { consolidate, findingKey } from '../review/consolidation.mjs';
import { persistent, stuck } from '../review/rounds.mjs';

/** @import {Finding} from '#src/review/contract.mjs' */
/** @import {TestServices} from '#test/types.d.ts' */
/** @import { Job } from '../types.d.ts' */

/** @param {string[]} blockers - Report titles
 * @returns {{ blockers: string[], checksPassed: boolean, responses: { id:
 * string, status: string, detail: string }[], head: string, reviewedSha:
 * string, reviewId: string, workId: string, minors: never[], verdict: string }} */
function round(...blockers) {
  return {
    blockers,
    checksPassed: true,
    responses: blockers.map((_, i) => ({
      id: `B${i + 1}`,
      status: 'fixed',
      detail: 'regression',
    })),
    head,
    reviewedSha: head,
    reviewId: 'review',
    workId: 'work',
    minors: [],
    verdict: 'CHANGES REQUESTED',
  };
}

/** @param {number[]} counts - New blockers of each round
 * @returns {ReturnType<typeof round>[]} A series where every fix works */
const series = counts =>
  counts.map((count, i) =>
    round(...Array.from({ length: count }, (_, n) => `failure ${i} ${n}`))
  );

it('calls a series stuck only when its fixes get nowhere', () => {
  const same = round('crash', 'broken save');
  assert.match(String(stuck([same, same, same])), /removed none/);
  assert.equal(stuck([same, same]), undefined);
  assert.equal(stuck([same, same, round('broken save')]), undefined);

  const red = { ...round('a'), checksPassed: false };
  assert.match(String(stuck([red, red, round('c')])), /checks/);
  assert.equal(stuck([red, round('b'), round('c')]), undefined);

  for (const counts of [
    [2, 2, 2, 2, 2],
    [1, 2, 3, 2, 3],
    [5, 3, 3, 3, 3, 3],
  ]) {
    assert.match(String(stuck(series(counts))), /not lower/, String(counts));
  }
  for (const counts of [
    [2, 2, 2, 2],
    [1, 1, 1, 1, 1, 1, 1],
    [2, 2, 2, 2, 1],
    [5, 4, 3, 3, 3],
    [3, 3, 3, 2, 3],
  ]) {
    assert.equal(stuck(series(counts)), undefined, String(counts));
  }
});

it('audits a clipped grant once, escalates at the ceiling and applies three owner rounds', async () => {
  await using t = await createTestServices();
  const { settings, reviews, jobs, audit, approvals } = t.services;
  await settings.update('swarm', { review: { maxTotalRounds: 3 } }, by);
  const work = await setup(t, { maxRounds: 2, autoExtend: true });
  await reviews.tick();
  await finish(t, changes);
  await reviews.tick();
  for (const commit of [next, 'c'.repeat(40)]) {
    await finish(t, 'B1 fixed: regression\nChecks: passed', { commit });
    await reviews.tick();
    await finish(
      t,
      changes.replace(head, commit).replace('crash', `failure ${commit[0]}`),
      { baseCommit: commit }
    );
    await reviews.tick();
    await reviews.tick();
  }
  const root = await jobs.get(work.id);
  const grants = await audit.list({ action: 'review.extended' });
  assert.equal(grants.length, 1);
  assert.equal(grants[0].target, work.id);
  assert.deepEqual(root.autopilot?.extensions, [grants[0].data]);
  assert.equal(root.autopilot?.limit, 3);
  assert.equal(root.autopilot?.status, 'needs owner');
  const [request] = await approvals.list({ jobId: work.id });
  assert.equal(request.detail.type, 'decision_request');
  assert.deepEqual(request.detail.trend, [1, 1, 1]);
  assert.match(request.summary, /Total review round limit/);
  assert.ok(request.detail.recommendation);
  const inbox = await notifications(
    t.services,
    { projectIds: null, owner: 'owner', admin: true },
    t.clock.now(),
    { cursor: 0, limit: 100 }
  );
  assert.ok(
    inbox.items.some(
      item => item.ref === request.ref && item.severity === 'warning'
    )
  );
  await approvals.decide(request.id, {
    approve: true,
    reviewChoice: 'three',
    roles: ['owner'],
    by: 'owner',
    via: 'web',
  });
  await reviews.tick();
  const resumed = await jobs.get(work.id);
  assert.equal(resumed.autopilot?.limit, 6);
  assert.equal(resumed.autopilot?.status, 'fixing');
});

it("goes on to a project's own ceiling in steps of its own", async () => {
  await using t = await createTestServices();
  const { settings, reviews, jobs, audit } = t.services;
  await settings.update('swarm', { review: { maxTotalRounds: 2 } }, by);
  const work = await setup(t, {
    maxRounds: 2,
    autoExtend: true,
    autoExtendRounds: 1,
    maxTotalRounds: 3,
  });
  await reviews.tick();
  await finish(t, changes);
  await reviews.tick();
  for (const commit of [next, 'c'.repeat(40)]) {
    await finish(t, 'B1 fixed: regression\nChecks: passed', { commit });
    await reviews.tick();
    await finish(
      t,
      changes.replace(head, commit).replace('crash', `failure ${commit[0]}`),
      { baseCommit: commit }
    );
    await reviews.tick();
    await reviews.tick();
  }

  const root = await jobs.get(work.id);
  const grants = await audit.list({ action: 'review.extended' });
  assert.equal(grants.length, 1);
  assert.equal(grants[0]?.data?.limit, 3);
  assert.equal(root.autopilot?.limit, 3);
  assert.equal(root.autopilot?.status, 'needs owner');
});

it('extends at seven and ten, then asks once at the ceiling', async () => {
  await using t = await createTestServices();
  const { reviews, jobs, approvals } = t.services;
  const work = await setup(t, { autoExtend: true });
  await reviews.tick();
  await finish(t, changes);
  await reviews.tick();
  for (let number = 2; number <= 12; number++) {
    const commit = number.toString(16).padStart(40, '0');
    await finish(t, 'B1 fixed: regression\nChecks: passed', { commit });
    await reviews.tick();
    const title = `failure in form ${number}`;
    await finish(t, changes.replace(head, commit).replace('crash', title), {
      baseCommit: commit,
    });
    await reviews.tick();
    if (number === 7 || number === 10) {
      const current = await jobs.get(work.id);
      assert.equal(current.autopilot?.status, 'fixing');
      assert.equal(current.autopilot?.automatic, true);
      assert.equal(current.autopilot?.limit, number === 7 ? 10 : 12);
    }
  }
  const [request, ...more] = await approvals.list({ jobId: work.id });
  assert.deepEqual(more, []);
  assert.match(request.summary, /Total review round limit/);
  const saved = await jobs.get(work.id);
  assert.equal(saved.autopilot?.approvedSha, undefined);
});

it('with the setting off, asks again when a grant of a person ends', async () => {
  for (const choice of /** @type {const} */ (['another', 'three'])) {
    await using t = await createTestServices();
    const { reviews, approvals, jobs, audit } = t.services;
    const work = await setup(t, { maxRounds: 1 });
    await reviews.tick();
    await finish(t, changes);
    await reviews.tick();
    const [request] = await approvals.list({ jobId: work.id });
    await approvals.decide(request.id, {
      approve: true,
      reviewChoice: choice,
      roles: ['owner'],
      by: 'owner',
      via: 'web',
    });
    await reviews.tick();
    const count = choice === 'three' ? 3 : 1;
    for (let i = 1; i <= count; i++) {
      const commit = String(i).repeat(40);
      await finish(t, 'B1 fixed: regression\nChecks: passed', { commit });
      await reviews.tick();
      await finish(
        t,
        changes.replace(head, commit).replace('crash', `failure ${i}`),
        {
          baseCommit: commit,
        }
      );
      await reviews.tick();
    }
    const { autopilot } = await jobs.get(work.id);
    assert.equal(autopilot?.status, 'needs owner');
    assert.equal(autopilot?.limit, count + 1);
    const grants = await audit.list({ action: 'review.extended' });
    assert.deepEqual(grants, []);
  }
});

it('treats formatted locations as the same blocker for convergence and escalation', () => {
  for (const finding of [
    '**src/job.mjs:32-35**: **crash**',
    '(**src/job.mjs:32**) **crash**',
    '__src/job.mjs:32__ — **crash**',
    '**crash** (`src/job.mjs:32:4`).',
    '**crash** — [`src/job.mjs:32`](src/job.mjs#L32)',
  ]) {
    const first = round('1. src/job.mjs:90 — crash');
    const latest = round(`1. ${finding}`);
    const rounds = [first, round('1. `src/job.mjs:21` — crash'), latest];
    assert.equal(
      new Set(rounds.map(item => findingKey(item.blockers[0]))).size,
      1,
      finding
    );
    assert.match(String(stuck(rounds)), /removed none/, finding);
    assert.equal(persistent(rounds), true, finding);
  }
});

it('ignores shifting file coordinates for convergence and escalation', () => {
  for (const template of [
    'Dockerfile:10 — crash',
    'src/job.mjs:107 and Makefile:10:2-12:4 — crash',
    'src/job.mjs:107 and src/save.mjs:97 — crash',
    'crash (`src/job.mjs:107:4`, `save.mjs:97:2-99:6`, src/log.mjs:8–10)',
  ]) {
    const rounds = [0, 1, 2].map(shift =>
      round(template.replaceAll(/\d+/g, n => String(Number(n) + shift)))
    );
    assert.match(String(stuck(rounds)), /removed none/, template);
    assert.equal(persistent(rounds), true, template);
  }
});

it('distinguishes endpoint ports while ignoring shifting file coordinates', () => {
  for (const template of [
    'src/server.mjs:LINE — localhost:PORT: connection refused',
    'src/server.mjs:LINE — 127.0.0.1:PORT: connection refused',
    'src/server.mjs:LINE — https://api.example.com:PORT: connection refused',
    'src/server.mjs:LINE — cannot connect to localhost:PORT',
    'cannot connect to `LOCALHOST:PORT` (src/server.mjs:LINE)',
    'src/server.mjs:LINE — cannot connect to 127.0.0.1:PORT',
    'src/server.mjs:LINE — cannot connect to [::1]:PORT',
    'cannot connect to https://api.example.com:PORT/api/status (src/server.mjs:LINE)',
  ]) {
    const first = round(template.replace('LINE', '4').replace('PORT', '8080'));
    const shifted = round(
      template.replace('LINE', '8').replace('PORT', '8080')
    );
    const other = round(template.replace('LINE', '9').replace('PORT', '9090'));
    const [key] = first.blockers.map(findingKey);
    assert.equal(findingKey(shifted.blockers[0]), key, template);
    assert.notEqual(findingKey(other.blockers[0]), key, template);
    assert.equal(persistent([first, shifted, other]), false, template);
  }
  assert.notEqual(
    findingKey('127.0.0.1:8080 is unreachable (src/server.mjs:4)'),
    findingKey('127.0.0.2:8080 is unreachable (src/server.mjs:8)')
  );
});

it('distinguishes endpoints within each predefined blocker class', () => {
  for (const cause of [
    'stale concurrent edit',
    'draft loss',
    'missing authorization check',
    'lease/retry race',
  ]) {
    const finding = `127.0.0.1:8080 ${cause.replace('/', ' or ')} (src/server.mjs:4)`;
    const shifted = finding.replace(':4', ':8');
    const other = shifted.replace('8080', '9090');
    const prior = [round(finding), round(shifted)];
    assert.equal(persistent([...prior, round(shifted)]), true, cause);
    assert.equal(persistent([...prior, round(other)]), false, cause);
    assert.notEqual(findingKey(finding), findingKey(other), cause);
    assert.deepEqual(consolidate([finding, other]), [`src — ${cause}: B1, B2`]);
  }
});

/** Run the fix of the last review and a review of it, in the findings format.
 * @param {TestServices} t - Test store
 * @param {number} number - Round about to be reviewed
 * @param {Finding[]} findings - What the review reports
 * @param {string} [outcome] - Report of the fix
 * @returns {Promise<void>} */
async function fixRound(
  t,
  number,
  findings,
  outcome = 'B1 fixed: regression\nChecks: passed'
) {
  const commit = number.toString(16).padStart(40, '0');
  await finish(t, outcome, { commit });
  await t.services.reviews.tick();
  await finish(t, report(commit, findings), { baseCommit: commit });
  await t.services.reviews.tick();
}

/** @param {number} number - Round
 * @returns {Finding} A blocker nobody reported before */
const newBlocker = number =>
  reportedFinding({
    reproduction: `case ${number}`,
    location: {
      file: 'src/feature.mjs',
      symbol: `site${number}`,
      component: `feature${number}`,
      line: number,
    },
  });

/** @param {TestServices} t - Test store
 * @param {Record<string,unknown>} [review] - Project options
 * @param {Finding[]} [findings] - Of the first review
 * @returns {Promise<Job>} Work whose first review asked for changes */
async function startSeries(t, review = {}, findings = [newBlocker(1)]) {
  // Without a value the project takes the setting's own default.
  const work = await setup(t, {
    convergence: 'converge',
    autoExtend: undefined,
    ...review,
  });
  await t.services.reviews.tick();
  await finish(t, report(head, findings), { baseCommit: head });
  await t.services.reviews.tick();
  return work;
}

it('goes on by default past the triage and budget limits without a person', async () => {
  await using t = await createTestServices();
  const { jobs, approvals, queue } = t.services;
  const work = await startSeries(t);
  for (let number = 2; number <= 8; number++) {
    await fixRound(t, number, [newBlocker(number)]);
    const saved = await jobs.get(work.id);
    assert.equal(saved.autopilot?.status, 'fixing', `round ${number}`);
  }
  const saved = await jobs.get(work.id);
  assert.equal(saved.autopilot?.limit, 10);
  const asked = await approvals.list({ jobId: work.id });
  assert.deepEqual(asked, []);
  const jobsRun = await queue.list({ limit: 100 });
  assert.ok(jobsRun.every(job => job.createdBy !== 'review-triage'));
});

it('asks a person once when the blockers do not get fewer, and goes on after their rounds', async () => {
  await using t = await createTestServices();
  const { jobs, approvals, reviews } = t.services;
  /** @param {number} n - Round
   * @returns {Finding[]} Two blockers nobody reported before */
  const pair = n => [newBlocker(n * 2), newBlocker(n * 2 + 1)];
  const both = 'B1 fixed: one\nB2 fixed: two\nChecks: passed';
  const work = await startSeries(t, {}, pair(1));
  for (let number = 2; number <= 5; number++) {
    await fixRound(t, number, pair(number), both);
  }
  const [request, ...more] = await approvals.list({ jobId: work.id });
  assert.deepEqual(more, []);
  assert.match(request.summary, /did not lower the number/);
  assert.match(request.summary, /Blockers: 2 → 2 → 2 → 2 → 2/);
  assert.match(request.summary, /Cancel and investigate/);

  await approvals.decide(request.id, {
    approve: true,
    reviewChoice: 'another',
    roles: ['owner'],
    by: 'owner',
    via: 'web',
  });
  await reviews.tick();
  // Their round helped, so Vespiary goes on by itself again.
  await fixRound(t, 6, [newBlocker(20)], both);
  await fixRound(t, 7, [newBlocker(21)]);
  const saved = await jobs.get(work.id);
  assert.equal(saved.autopilot?.status, 'fixing');
  assert.equal(saved.autopilot?.automatic, true);
  assert.equal(saved.autopilot?.approvedSha, undefined);
});

it('never passes the ceiling by itself, also after the rounds of a person', async () => {
  await using t = await createTestServices();
  const { jobs, approvals, reviews, settings } = t.services;
  await settings.update('swarm', { review: { maxTotalRounds: 2 } }, by);
  const work = await startSeries(t);
  for (const number of [2, 3]) {
    if (number === 3) {
      const [first] = await approvals.list({ jobId: work.id });
      await approvals.decide(first.id, {
        approve: true,
        reviewChoice: 'another',
        roles: ['owner'],
        by: 'owner',
        via: 'web',
      });
      await reviews.tick();
    }
    await fixRound(t, number, [newBlocker(number)]);
    const saved = await jobs.get(work.id);
    assert.equal(saved.autopilot?.status, 'needs owner', `round ${number}`);
  }
  const requests = await approvals.list({ jobId: work.id });
  assert.equal(requests.length, 2);
});

it('takes the setting of the instance where the project has none', async () => {
  await using t = await createTestServices();
  const { approvals, settings } = t.services;
  await settings.update('swarm', { review: { autoExtend: false } }, by);
  const work = await setup(t, { maxRounds: 1, autoExtend: undefined });
  await t.services.reviews.tick();
  await finish(t, changes);
  await t.services.reviews.tick();
  const [request] = await approvals.list({ jobId: work.id });
  assert.match(request.summary, /Review round limit reached/);
});

it('goes on where a triage that may approve has no independent reviewer', async () => {
  await using t = await createTestServices();
  const { jobs } = t.services;
  const work = await startSeries(t, {
    softLimit: 1,
    autoShipWhenTriaged: true,
  });
  const saved = await jobs.get(work.id);
  assert.equal(saved.autopilot?.status, 'fixing');
});

it('reviews a fix whose report has gaps, unless it disputes a blocker', async t => {
  for (const [outcome, status] of [
    ['done', 'reviewing'],
    ['B1 disputed: the guard rejects it', 'needs owner'],
    ['- B1 Disputed: the guard rejects it', 'needs owner'],
  ]) {
    await t.test(status, async () => {
      await using db = await createTestServices();
      const { jobs, reviews } = db.services;
      const work = await startSeries(db, {}, [newBlocker(1), newBlocker(2)]);
      await finish(db, outcome, { commit: next });
      await reviews.tick();
      const saved = await jobs.get(work.id);
      assert.equal(saved.autopilot?.status, status);
    });
  }
});

it('files the notes of a series as follow-ups as soon as it asks', async () => {
  await using t = await createTestServices();
  const { followups, jobs, approvals, settings } = t.services;
  await settings.update('swarm', { review: { maxTotalRounds: 1 } }, by);
  const noted = reportedFinding({
    class: 'wrong-result',
    reachable: 'multi-actor race',
  });
  const work = await startSeries(t, {}, [newBlocker(1), noted]);
  const saved = await jobs.get(work.id);
  assert.equal(saved.autopilot?.status, 'needs owner');
  // With nobody to triage for it, the question keeps its own reason.
  const [request] = await approvals.list({ jobId: work.id });
  assert.match(request.summary, /Total review round limit/);
  const filed = await followups.list(
    { projects: [work.projectId] },
    { limit: 10 }
  );
  assert.equal(filed.items.length, 1);
  assert.equal(filed.items[0].finding.class, 'wrong-result');
});

it('knows a reworded blocker by its site, so rewording cannot hide a stuck series', async () => {
  await using t = await createTestServices();
  const { jobs, approvals } = t.services;
  // One defect, as three reviews word it.
  const [first, second, third] = [
    'Save before closing.',
    'The close path drops the value.',
    'Closing loses what was typed.',
  ].map(suggestion => reportedFinding({ suggestion }));
  const work = await startSeries(t, {}, [first]);
  await fixRound(t, 2, [second]);
  await fixRound(t, 3, [third]);
  const saved = await jobs.get(work.id);
  assert.equal(saved.autopilot?.status, 'needs owner');
  const [request] = await approvals.list({ jobId: work.id });
  assert.match(request.summary, /Recurring blocker/);
});

it('asks where the triage before a question cannot be queued', async t => {
  await using db = await createTestServices();
  const { jobs, approvals, settings, queue } = db.services;
  await settings.update('swarm', {
    fallbacks: ['claude'],
    review: { maxTotalRounds: 1 },
  });
  const enqueue = queue.enqueue;
  t.mock.method(
    queue,
    'enqueue',
    /** @type {typeof enqueue} */ (
      (input, actor) => {
        if (actor.by === 'review-triage') {
          throw invalid('no such model');
        }
        return enqueue(input, actor);
      }
    )
  );
  const work = await startSeries(db);
  const saved = await jobs.get(work.id);
  assert.equal(saved.autopilot?.status, 'needs owner');
  const [request] = await approvals.list({ jobId: work.id });
  assert.match(request.summary, /Total review round limit/);
});

it('leaves no parked triage behind when it asks', async () => {
  await using t = await createTestServices();
  const { jobs, settings, queue, reviews } = t.services;
  await settings.update('swarm', {
    fallbacks: ['claude'],
    review: { maxTotalRounds: 1 },
  });
  const work = await startSeries(t);
  const triage = await queue.lease({ nodeId: 'node', labels: [] });
  assert.equal(triage?.createdBy, 'review-triage');
  await queue.fail(triage.id, String(triage.leaseToken), { error: 'broken' });
  const parked = await jobs.get(triage.id);
  assert.equal(parked.state, 'parked');
  await reviews.tick();
  const saved = await jobs.get(work.id);
  assert.equal(saved.autopilot?.status, 'needs owner');
  const after = await jobs.get(triage.id);
  assert.equal(after.state, 'cancelled');
});
