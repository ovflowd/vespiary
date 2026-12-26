import assert from 'node:assert/strict';
import { it } from 'node:test';

import { by, changes, finish, head, next, setup } from '#test/review.mjs';
import { createTestServices } from '#test/services.mjs';

import { notifications } from '../notifications.mjs';
import { consolidate } from '../review/consolidation.mjs';
import { convergence, persistent } from '../review/rounds.mjs';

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

it('requires a fix even for flat counts and rejects growing counts or failed checks', () => {
  const first = round('crash');
  assert.equal(convergence([round('crash', 'broken save'), first]), undefined);
  assert.equal(convergence([first, round('broken save')]), undefined);
  assert.match(String(convergence([first, first])), /confirmed fixed/);
  assert.match(String(convergence([first, round('a', 'b')])), /increased/);
  assert.match(
    String(convergence([{ ...first, checksPassed: false }, round('other')])),
    /checks/
  );
  assert.match(
    String(convergence([round('a draft'), round('b draft'), round('c draft')])),
    /third/
  );
});

it('audits a clipped grant once, escalates at the ceiling and applies three owner rounds', async () => {
  await using t = await createTestServices();
  const { settings, reviews, jobs, audit, approvals } = t.services;
  await settings.update('swarm', { review: { maxTotalRounds: 3 } }, by);
  const work = await setup(t, { maxRounds: 2 });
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

it('extends at seven and ten, then asks immediately when progress stalls', async () => {
  await using t = await createTestServices();
  const { reviews, jobs, approvals } = t.services;
  const work = await setup(t);
  await reviews.tick();
  await finish(t, changes);
  await reviews.tick();
  for (let number = 2; number <= 11; number++) {
    const commit = number.toString(16).padStart(40, '0');
    await finish(t, 'B1 fixed: regression\nChecks: passed', { commit });
    await reviews.tick();
    const title = `failure in form ${Math.min(number, 10)}`;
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
  const [request] = await approvals.list({ jobId: work.id });
  assert.match(request.summary, /No previous blocker was confirmed fixed/);
});

it('asks again when an owner grant expires despite convergence', async () => {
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
    for (const comparison of [rounds.slice(0, 2), [first, latest]]) {
      assert.match(String(convergence(comparison)), /confirmed fixed/, finding);
    }
    assert.match(String(convergence(rounds)), /third/, finding);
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
    assert.match(
      String(convergence(rounds.slice(0, 2))),
      /confirmed fixed/,
      template
    );
    assert.match(String(convergence(rounds)), /third/, template);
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
    assert.match(
      String(convergence([first, shifted])),
      /confirmed fixed/,
      template
    );
    assert.equal(convergence([first, other]), undefined, template);
    assert.equal(persistent([first, shifted, other]), false, template);
  }
  assert.equal(
    convergence([
      round('127.0.0.1:8080 is unreachable (src/server.mjs:4)'),
      round('127.0.0.2:8080 is unreachable (src/server.mjs:8)'),
    ]),
    undefined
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
    assert.equal(convergence([round(finding), round(other)]), undefined, cause);
    assert.deepEqual(consolidate([finding, other]), [`src — ${cause}: B1, B2`]);
  }
});
