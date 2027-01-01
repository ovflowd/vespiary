import assert from 'node:assert/strict';
import { it } from 'node:test';

import { quoteLines } from '#core/text.mjs';
import { buildGrant } from '#git/grant.mjs';
import {
  awaitRetry,
  setup,
  finish,
  by,
  head,
  next,
  approved,
  defect,
  note,
  changes,
} from '#test/review.mjs';
import { createTestServices } from '#test/services.mjs';
it('retries refused and malformed approvals without enrolling them', async () => {
  await using t = await createTestServices();
  const work = await setup(t);
  const { reviews, jobs, kv } = t.services;
  await t.services.settings.update('swarm', { fallbacks: ['claude'] });
  await reviews.tick();
  await finish(t, "APPROVED\nI'm unable to complete this review.");
  await reviews.tick();
  const retrying = await jobs.get(work.id);
  assert.equal(retrying.autopilot?.status, 'reviewing');
  await awaitRetry(t, 15000);
  await finish(
    t,
    `APPROVED\n1. Broken save\nRelease blocker: unknown\n${note}`
  );
  await reviews.tick();
  await awaitRetry(t, 30000);
  await finish(t, 'invalid');
  await reviews.tick();
  const root = await jobs.get(work.id);
  assert.equal(root.autopilot?.status, 'stuck');
  const keys = await kv.keys('merge.reviews');
  assert.deepEqual(keys, []);
});

it('keeps shell reproductions and multiline locations with the correct defect', async () => {
  await using t = await createTestServices();
  await setup(t);
  const { reviews, queue } = t.services;
  await reviews.tick();
  const blocker =
    '1. Missing fallback\nsrc/x:1\nRelease blocker: yes\nReproduction: foo || bar\nSuggested fix: catch errors';
  const minor =
    '2. Naming\nsrc/y:2\nRelease blocker: no\nReproduction: read\nSuggested fix: rename';
  await finish(t, `${blocker}\n${minor}\nVERDICT: CHANGES REQUESTED ${head}`);
  await reviews.tick();
  const [fix] = await queue.list();
  assert.ok(fix.prompt.includes(quoteLines(blocker)));
  assert.ok(fix.prompt.includes(quoteLines(minor)));
});

it('keeps blocker counts out of minor-only reports and the merge gate', async () => {
  await using t = await createTestServices();
  const work = await setup(t);
  const { reviews, jobs, queue } = t.services;
  await reviews.tick();
  const review = await finish(t, `${note}\nBlocker count: 0\n${approved}`);
  await reviews.tick();
  const root = await jobs.get(work.id);
  assert.equal(root.autopilot?.status, 'approved');
  assert.equal(review.metadata.reviewBlocked, false);
  assert.deepEqual(review.metadata.minors, [note]);
  const pending = await queue.list();
  assert.deepEqual(pending, []);
});

it('allows a named full comparison base alongside the reviewed commit', async () => {
  await using t = await createTestServices();
  const work = await setup(t);
  await t.services.reviews.tick();
  await finish(
    t,
    `Reviewed commit: ${head}\nBase commit: ${next}\n${approved}`
  );
  await t.services.reviews.tick();
  const root = await t.services.jobs.get(work.id);
  assert.equal(root.autopilot?.approvedSha, head);
});

for (const [legacy, expected] of [
  [null, {}],
  [
    { enabled: false, provider: 'claude', maxRounds: 12 },
    {
      review: {
        enabled: false,
        reviewer: { provider: 'claude' },
        maxRounds: 12,
      },
    },
  ],
  [{ provider: null, maxRounds: 5 }, { review: { maxRounds: 5 } }],
  [{ maxRounds: 12 }, { review: { maxRounds: 12 } }],
]) {
  it(`lists and repairs a project with legacy review ${JSON.stringify(legacy)}`, async () => {
    await using t = await createTestServices();
    const { projects } = t.services;
    const project = await projects.create({
      name: 'legacy',
      sourceKind: 'git',
      source: 'https://example.org/repo',
    });
    const other = { codex: { model: 'gpt-5' }, protectedBranches: ['stable'] };
    await t.store.run('UPDATE projects SET provider_overrides=? WHERE id=?', [
      JSON.stringify({ ...other, review: legacy }),
      project.id,
    ]);
    const [listed] = await projects.list();
    assert.deepEqual(listed?.providerOverrides, { ...other, ...expected });
    const overrides = { ...other, review: { maxRounds: 4 } };
    const edited = await projects.update(project.id, {
      providerOverrides: overrides,
    });
    assert.deepEqual(edited.providerOverrides, overrides);
  });
}

it('allows up to twenty rounds for projects and the swarm', async () => {
  await using t = await createTestServices();
  const { settings, projects } = t.services;
  const work = await setup(t);
  const swarm = await settings.get('swarm');
  assert.equal(swarm.review.maxRounds, 7);
  const updated = await settings.update(
    'swarm',
    { review: { maxRounds: 20 } },
    by
  );
  assert.equal(updated.value.review.maxRounds, 20);
  await assert.rejects(
    settings.update('swarm', { review: { autoExtendRounds: 9 } }, by)
  );
  await assert.rejects(
    projects.update(work.projectId, {
      providerOverrides: { review: { maxRounds: 21 } },
    })
  );
  await assert.rejects(
    settings.update('swarm', { review: { maxRounds: 21 } }, by)
  );
});

it('freezes the extended limit even when project settings later increase', async () => {
  await using t = await createTestServices();
  const work = await setup(t, { maxRounds: 1 });
  const { reviews, approvals, projects, jobs, queue } = t.services;
  await reviews.tick();
  await finish(t, changes);
  await reviews.tick();
  const [request] = await approvals.list({ jobId: work.id });
  await approvals.decide(request.id, {
    by: 'human',
    via: 'web',
    approve: true,
    roles: ['owner'],
  });
  await reviews.tick();
  await projects.update(work.projectId, {
    providerOverrides: { review: { maxRounds: 7, autoExtend: false } },
  });
  for (const digit of ['b']) {
    const commit = digit.repeat(40);
    await finish(t, 'B1 fixed: opens job safely', { commit });
    await reviews.tick();
    await finish(
      t,
      changes.replace(head, commit).replace('crash', 'different bug'),
      { baseCommit: commit }
    );
    await reviews.tick();
  }
  const root = await jobs.get(work.id);
  assert.equal(root.autopilot?.status, 'needs owner');
  const pending = await queue.list();
  assert.deepEqual(pending, []);
});

it('uses the previous reviewed SHA when the original checkout is unknown', async () => {
  await using t = await createTestServices();
  await setup(t);
  const { reviews, queue } = t.services;
  await reviews.tick();
  const [full] = await queue.list();
  assert.match(full.prompt, /R00.*whole diff/i);
  assert.match(full.prompt, /wrong result.*main path/i);
  assert.match(full.prompt, /recorded decision/i);
  await finish(t, changes);
  await reviews.tick();
  await finish(t, 'B1 fixed: opens job safely', {
    commit: next,
    baseCommit: 'c'.repeat(40),
  });
  await reviews.tick();
  const [verify] = await queue.list();
  assert.match(verify.prompt, /R01.*verify/i);
  assert.match(verify.prompt, /inspect every file in the review diff/);
  assert.ok(verify.prompt.includes(`Otherwise compare against ${head}.`));
  assert.match(verify.prompt, /unchanged.*security/i);
  assert.ok(verify.prompt.includes(defect));
});

it('tells the reviewer which checks ran, and a fix which ones to run', async () => {
  await using t = await createTestServices();
  const { projects, reviews, queue } = t.services;
  const project = await projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: 'https://git.example.com/acme/demo.git',
    defaultBranch: 'main',
    pushBranches: true,
    providerOverrides: {
      review: { convergence: 'strict' },
      mergeQueue: {
        enabled: true,
        checks: [['npm', 'test']],
        jobChecks: [['npm', 'run', 'test:changed']],
      },
    },
  });
  /**
   * @param {string} gateChecks - The list that the job ran
   * @returns {Promise<string>}
   */
  const reviewOf = async gateChecks => {
    await queue.enqueue({ project: project.id, title: 'a', prompt: 'p' }, by);
    await finish(t, 'done', {
      commit: head,
      pushed: true,
      gatePassed: true,
      gateChecks,
    });
    await reviews.tick();
    const [review] = await queue.list({ state: 'queued' });
    return review.prompt;
  };
  const shorter = await reviewOf('jobChecks');
  assert.match(shorter, /only the shorter list of checks/);
  await finish(t, changes);
  await reviews.tick();
  const [fix] = await queue.list({ state: 'queued' });
  assert.ok(
    fix.prompt.includes('Checks to run: [["npm","run","test:changed"]]')
  );
  await queue.cancel(fix.id, by);
  const full = await reviewOf('checks');
  assert.doesNotMatch(full, /shorter list/);
});

for (const [name, pinned, metadata, shorter] of /** @type {const} */ ([
  ['with recorded lineage and without a pull request', 'branch', {}, true],
  [
    'with verified pinned lineage and without a pull request',
    'known',
    {},
    true,
  ],
  [
    'with unknown pinned lineage and without a pull request',
    'unknown',
    {},
    false,
  ],
  [
    'with recorded lineage and a pull request',
    'branch',
    { pullRequest: { number: 7, state: 'open' } },
    false,
  ],
])) {
  it(`names the checks that a fix on a branch ${name} runs`, async () => {
    await using t = await createTestServices();
    const { projects, reviews, queue } = t.services;
    const checks = [['npm', 'test']];
    const jobChecks = [['npm', 'run', 'test:changed']];
    const project = await projects.create({
      name: 'demo',
      sourceKind: 'git',
      source: 'https://git.example.com/acme/demo.git',
      defaultBranch: 'main',
      pushBranches: true,
      providerOverrides: {
        review: { convergence: 'strict' },
        mergeQueue: { enabled: true, checks, jobChecks },
      },
    });
    if (pinned === 'known') {
      const source = await queue.enqueue(
        { project: project.id, title: 'source', prompt: 'p' },
        by
      );
      await finish(t, 'done', { commit: head, pushed: true });
      await reviews.stop(source.id);
    }
    const root = await queue.enqueue(
      {
        project: project.id,
        title: 'a',
        prompt: 'p',
        baseRef: pinned === 'branch' ? 'main' : head,
        metadata:
          pinned === 'branch' ? {} : { repairFrom: head, targetBranch: 'main' },
      },
      by
    );
    await finish(t, 'done', { commit: head, pushed: true, ...metadata });
    await reviews.tick();
    await finish(t, changes);
    await reviews.tick();
    const [fix] = await queue.list({ state: 'queued' });
    assert.equal(fix.branch, `vespiary/${root.id}`);
    assert.equal(fix.baseRef, 'main');
    const grant = await buildGrant(
      {
        services: t.services,
        host: { fetch, now: Date.now },
        log: { warn() {} },
      },
      {
        jobId: fix.id,
        projectId: project.id,
        purpose: 'job',
        mode: fix.mode,
        baseRef: fix.baseRef,
        job: fix,
      }
    );
    assert.deepEqual(grant.jobChecks, shorter ? jobChecks : undefined);
    const told = JSON.stringify(shorter ? jobChecks : checks);
    assert.ok(fix.prompt.includes(`Checks to run: ${told}`));
  });
}

it('protects completed dependencies until the series has consumed them', async () => {
  await using t = await createTestServices();
  const work = await setup(t);
  const { jobs, reviews } = t.services;
  await reviews.tick();
  const review = await finish(t, approved);
  const removed = await jobs.remove({ ids: [review.id, work.id] }, by);
  assert.equal(removed.deleted, 0);
  await reviews.tick();
  const root = await jobs.get(work.id);
  assert.equal(root.autopilot?.status, 'approved');
  const done = await jobs.remove({ ids: [review.id, work.id] }, by);
  assert.equal(done.deleted, 2);
});

it('stops and alerts once when an attached review has disappeared', async () => {
  await using t = await createTestServices();
  const work = await setup(t);
  const { jobs, reviews } = t.services;
  await reviews.tick();
  const review = await finish(t, approved);
  await t.store.run('DELETE FROM job_results WHERE job_id=?', [review.id]);
  await t.store.run('DELETE FROM jobs WHERE id=?', [review.id]);
  await reviews.tick();
  await reviews.tick();
  const root = await jobs.get(work.id);
  assert.equal(root.autopilot?.status, 'stopped');
  assert.equal(t.eventsOf('alert').length, 1);
});

it('continues a maximum length branch without a round suffix', async () => {
  await using t = await createTestServices();
  const work = await setup(t, {}, 'x'.repeat(200));
  const { jobs, reviews } = t.services;
  await reviews.tick();
  await finish(t, changes);
  await reviews.tick();
  await reviews.tick();
  const root = await jobs.get(work.id);
  assert.equal(root.autopilot?.status, 'fixing');
  assert.equal(t.eventsOf('alert').length, 0);
});

it('stops at seven reviews and never enrolls cancelled work', async () => {
  await using t = await createTestServices();
  const work = await setup(t);
  const { reviews, jobs, approvals, kv, queue } = t.services;
  await reviews.tick();
  for (let round = 0; round < 7; round++) {
    const commit = (10 + round).toString(16).padStart(40, 'a');
    if (round > 0) {
      await finish(t, 'B1 fixed: tests each form', { commit });
      await reviews.tick();
    }
    const report = changes
      .replace(head, commit)
      .replace('crash', `failure in form ${round}`);
    await finish(t, report, { baseCommit: commit });
    await reviews.tick();
  }
  const root = await jobs.get(work.id);
  assert.equal(root.autopilot?.round, 7);
  assert.equal(root.autopilot?.status, 'needs owner');
  const [request] = await approvals.list({ jobId: work.id });
  assert.match(String(request.detail.history), /#7 /);
  await approvals.decide(request.id, {
    by: 'owner',
    via: 'web',
    roles: ['owner'],
    approve: false,
  });
  await reviews.tick();
  const stopped = await jobs.get(work.id);
  assert.equal(stopped.autopilot?.status, 'stopped');
  const pending = await queue.list();
  assert.deepEqual(pending, []);
  const requests = await kv.keys('merge.reviews');
  assert.deepEqual(requests, []);
});

it('withdraws an outstanding owner decision when the published head changes', async () => {
  await using t = await createTestServices();
  const work = await setup(t, { maxRounds: 1 });
  const { reviews, jobs, approvals } = t.services;
  await reviews.tick();
  await finish(t, changes);
  await reviews.tick();
  const [request] = await approvals.list({ jobId: work.id });
  await t.store.run('UPDATE jobs SET metadata=? WHERE id=?', [
    JSON.stringify({ commit: head, pushed: true }),
    work.id,
  ]);
  await reviews.observe(work.projectId, 'topic', next);
  const stale = await approvals.get(request.id);
  assert.equal(stale.state, 'cancelled');
  const root = await jobs.get(work.id);
  assert.equal(root.autopilot?.status, 'superseded');
});
