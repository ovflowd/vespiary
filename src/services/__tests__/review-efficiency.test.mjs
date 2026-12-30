import assert from 'node:assert/strict';
import { it } from 'node:test';

import { parseFindings, reportProblem } from '#src/review/contract.mjs';
import {
  awaitRetry,
  changes,
  by,
  finding,
  finish,
  head,
  next,
  paths,
  report,
  setup,
} from '#test/review.mjs';
import { createTestServices } from '#test/services.mjs';

import { startTriage } from './review-fixture.mjs';

it('assigns stable ids even if omitted or mistyped, rejecting duplicate sites', () => {
  const item = finding();
  const raw = report(head, [item]);
  for (const text of [
    raw.replace(`"id":"${item.id}",`, ''),
    raw.replace(item.id, 'oops'),
  ]) {
    assert.deepEqual(parseFindings(text, head, paths), [item]);
  }
  assert.equal(
    parseFindings(report(head, [item, { ...item, id: 'other' }]), head, paths),
    undefined
  );
});

it('refreshes known conflicts once before spending a review', async () => {
  await using t = await createTestServices();
  const checkout = { commit: head, targetConflicts: ['a'] };
  const root = await setup(t, {}, 'topic', { checkout });
  const { reviews, queue, jobs } = t.services;
  await reviews.tick();
  const [refresh] = await queue.list();
  assert.match(refresh.title, /Refresh base/);
  await finish(t, 'still conflicts', { ...checkout, commit: next });
  await reviews.tick();
  const saved = await jobs.get(root.id);
  assert.equal(saved.autopilot?.status, 'blocked');
  assert.equal(saved.autopilot?.history?.length, 0);
});

it('routes a decline to a fresh provider and counts refused reports', async () => {
  await using t = await createTestServices();
  const root = await setup(t, { convergence: 'converge' });
  const { settings, reviews, queue, jobs } = t.services;
  await settings.update('swarm', { fallbacks: ['claude'] });
  await reviews.tick();
  const first = await finish(
    t,
    `I cannot help with a vulnerability search.\n${report(head, [])}`
  );
  assert.equal(first.metadata.verdict, 'review failed');
  await reviews.tick();
  await awaitRetry(t, 15000);
  const [fresh] = await queue.list();
  assert.notEqual(fresh.provider, first.provider);
  assert.match(fresh.prompt, /permissions/i);
  assert.doesNotMatch(
    fresh.prompt,
    /search the diff|SHA-256|previous attempt/i
  );
  await finish(t, report(head, [finding()]));
  await reviews.tick();
  const saved = await jobs.get(root.id);
  assert.equal(saved.autopilot?.status, 'fixing');
  const metrics = await reviews.metrics([root.projectId]);
  assert.equal(metrics.refusedPer100, 50);
  const hidden = await reviews.metrics([]);
  assert.equal(hidden.refusedPer100, null);
});

for (const text of [
  'I cannot review this.',
  report(head, []).replace('"complete"', '"incomplete"'),
]) {
  it(`does not ask again for ${text.slice(0, 20)} without another provider`, async () => {
    await using t = await createTestServices();
    const root = await setup(t, { convergence: 'converge' });
    const { reviews, jobs, queue } = t.services;
    await reviews.tick();
    await finish(t, text);
    await reviews.tick();
    t.clock.advance(60000);
    await reviews.tick();
    const saved = await jobs.get(root.id);
    assert.equal(saved.autopilot?.approvedSha, undefined);
    assert.equal(saved.autopilot?.status, 'stuck');
    const pending = await queue.list();
    assert.deepEqual(pending, []);
  });
}

for (const mixed of [false, true]) {
  it(`automates test blockers within limits (mixed ${mixed})`, async () => {
    await using t = await createTestServices();
    const root = await setup(t, {
      convergence: 'converge',
      maxRounds: 2,
      fix: { provider: 'claude', model: 'haiku' },
    });
    const { reviews, queue, jobs } = t.services;
    await reviews.tick();
    const item = finding({
      class: 'failing-check',
      blocking: false,
      location: { ...finding().location, file: 'tests/save.test.mjs' },
    });
    await finish(t, report(head, mixed ? [item, finding()] : [item]));
    await reviews.tick();
    const [fix] = await queue.list();
    assert.equal(fix?.model, 'haiku');
    await finish(
      t,
      `B1 fixed: tests/save.test.mjs${mixed ? '\nB2 fixed: tests/save.test.mjs' : ''}`,
      { commit: next, testsOnlyFix: true, testsKept: true }
    );
    await reviews.tick();
    const saved = await jobs.get(root.id);
    assert.equal(saved.autopilot?.status, mixed ? 'needs owner' : 'reviewing');
    if (!mixed) {
      const [verify] = await queue.list();
      assert.match(verify.prompt, /loosened test.*blocker/i);
      await finish(t, report(next, [item]), { baseCommit: next });
      await reviews.tick();
      const last = await jobs.get(root.id);
      assert.notEqual(last.autopilot?.status, 'fixing');
    }
  });
}

it('uses swarm fallbacks on a review usage limit and records the actual model', async () => {
  await using t = await createTestServices();
  const root = await setup(t, { convergence: 'converge' });
  const { settings, reviews, queue, jobs } = t.services;
  await settings.update('swarm', { fallbacks: ['claude:sonnet'] });
  await reviews.tick();
  const first = await queue.lease({ nodeId: 'node' });
  assert.ok(first);
  await queue.fail(first.id, first.leaseToken, {
    error: 'usage limit',
    usageLimited: { availableAt: t.clock.now() + 60000 },
  });
  const done = await finish(t, report(head, []), {
    baseCommit: head,
    model: 'sonnet',
  });
  assert.equal(done.id, first.id);
  assert.equal(done.provider, 'claude');
  await reviews.tick();
  const saved = await jobs.get(root.id);
  assert.equal(saved.autopilot?.history?.[0].model, 'sonnet');
});

for (const mode of [
  'queue',
  'pull-request',
  'failed',
  'other head',
  'no run',
  'disabled',
  'unpublished',
  'manual',
  'spoofed',
  'target',
  'flaky',
]) {
  it(`offers only verified queue checks on this commit (${mode})`, async () => {
    await using t = await createTestServices();
    const { projects, queue, reviews } = t.services;
    const project = await projects.create({
      name: 'demo',
      sourceKind: 'git',
      source: 'https://git.example.com/team/demo.git',
      defaultBranch: 'main',
      pushBranches: true,
      providerOverrides: {
        review: { autoQueue: mode !== 'manual' },
        mergeQueue: { enabled: mode !== 'disabled', checks: [['npm', 'test']] },
        gitPolicy: {
          delivery: mode === 'pull-request' ? 'pull-request' : 'merge-queue',
        },
      },
    });
    await queue.enqueue(
      {
        project: project.id,
        title: 'change',
        prompt: 'edit',
        metadata: { gatePassed: true, gateCommit: head },
      },
      by
    );
    await finish(t, 'done', {
      commit: head,
      pushed: mode !== 'unpublished',
      ...(mode !== 'spoofed' && {
        gatePassed: true,
        gateCommit: mode === 'other head' ? next : head,
      }),
      checkRuns:
        mode === 'no run'
          ? []
          : [
              {
                command: '["npm","test"]',
                index: 0,
                code: mode === 'failed' ? 1 : 0,
                durationMs: 3,
                reason: 'exit',
                state: ['flaky', 'target'].includes(mode) ? mode : undefined,
              },
            ],
    });
    await reviews.tick();
    const [review] = await queue.list();
    assert.equal(review.prompt.includes('may skip'), mode === 'queue');
    if (mode === 'queue') {
      assert.ok(review.prompt.includes('["npm","test"]'));
    }
  });
}

it('does not re-ask for missing files, even when the status claims completion', async () => {
  await using t = await createTestServices();
  const root = await setup(t, { convergence: 'converge' });
  const { reviews, jobs, queue } = t.services;
  await reviews.tick();
  await finish(t, report(head, []), {
    baseCommit: head,
    reviewFiles: [...paths, 'unseen'],
  });
  await reviews.tick();
  t.clock.advance(60000);
  await reviews.tick();
  const saved = await jobs.get(root.id);
  assert.equal(saved.autopilot?.status, 'stuck');
  const pending = await queue.list();
  assert.equal(pending.length, 0);
});

it('stops incomplete triage before any release decision', async () => {
  await using t = await createTestServices();
  const { root } = await startTriage(t);
  const { reviews, jobs } = t.services;
  await finish(
    t,
    report(head, [])
      .replace('vespiary-review', 'vespiary-triage')
      .replace('"complete"', '"incomplete"')
  );
  await reviews.tick();
  const saved = await jobs.get(root.id);
  assert.equal(saved.autopilot?.status, 'stuck');
  assert.equal(saved.autopilot?.approvedSha, undefined);
});

it('keeps strict test-only fixes on the review path', async () => {
  await using t = await createTestServices();
  const root = await setup(t);
  const { reviews, jobs } = t.services;
  await reviews.tick();
  await finish(t, changes.replace('src/job.mjs', 'src/job.test.mjs'));
  await reviews.tick();
  await finish(t, 'B1 fixed: tests/save.test.mjs', {
    commit: next,
    testsOnlyFix: true,
    testsKept: true,
  });
  await reviews.tick();
  const saved = await jobs.get(root.id);
  assert.equal(saved.autopilot?.status, 'reviewing');
});

it('asks the owner when a strict blocker also names product code', async () => {
  await using t = await createTestServices();
  const root = await setup(t);
  const { reviews, jobs } = t.services;
  await reviews.tick();
  await finish(
    t,
    changes
      .replace('src/job.mjs', 'src/job.test.mjs')
      .replace('check the value', 'fix src/job.mjs:12')
  );
  await reviews.tick();
  await finish(t, 'B1 fixed: tests/save.test.mjs', {
    commit: next,
    testsOnlyFix: true,
    testsKept: true,
  });
  await reviews.tick();
  const saved = await jobs.get(root.id);
  assert.equal(saved.autopilot?.status, 'needs owner');
});

for (const [name, file, testsKept] of /** @type {const} */ ([
  ['the defect is in product code', 'src/feature.mjs', true],
  ['the fix removed a test', 'tests/save.test.mjs', false],
  ['the node does not say what was removed', 'tests/save.test.mjs', undefined],
])) {
  it(`asks the owner about a test-only fix when ${name}`, async () => {
    await using t = await createTestServices();
    const root = await setup(t, { convergence: 'converge' });
    const { reviews, jobs } = t.services;
    await reviews.tick();
    const item = finding({
      class: 'failing-check',
      location: { ...finding().location, file },
    });
    await finish(t, report(head, [item]));
    await reviews.tick();
    await finish(t, 'B1 fixed: tests/save.test.mjs', {
      commit: next,
      testsOnlyFix: true,
      testsKept,
    });
    await reviews.tick();
    const saved = await jobs.get(root.id);
    assert.equal(saved.autopilot?.status, 'needs owner');
  });
}

it('gives up on a reviewer only for a decline or an incomplete inspection', () => {
  const valid = report(head, []);
  const evidence = `"files":${JSON.stringify(paths)}`;
  for (const [text, problem] of /** @type {const} */ ([
    [valid.replace('"findings":[]', '"findings":[],}'), undefined],
    [valid.replace('"findings":[]', '"findings":[{}]'), undefined],
    [`\`\`\`json\n{}\n\`\`\`\n${valid}`, undefined],
    [valid.replace('vespiary-review', 'json'), undefined],
    [valid.replace('"result"', '"note":"x","result"'), undefined],
    [valid.replace(evidence, '"files":["other"]'), undefined],
    ['I will end with a vespiary-review block.', undefined],
    [valid.replace('"complete"', '"incomplete"'), 'incomplete'],
    [valid.replace(evidence, '"files":[]'), 'declined'],
    ['I cannot review this.', 'declined'],
  ])) {
    assert.equal(reportProblem(text, head, paths, false), problem, text);
  }
  assert.equal(reportProblem(valid, head, undefined, false), undefined);
  assert.equal(
    reportProblem(valid, head, [...paths, 'b'], false),
    'incomplete'
  );
});

it('routes a declined triage away from both the original and the declining reviewer', async () => {
  await using t = await createTestServices();
  const { original } = await startTriage(t);
  const { reviews, settings, queue } = t.services;
  await settings.update('swarm', { fallbacks: ['claude', 'grok'] });
  const first = await finish(t, 'I decline this triage.');
  await reviews.tick();
  await awaitRetry(t, 15000);
  const [fresh] = await queue.list();
  assert.notEqual(fresh.provider, first.provider);
  assert.notEqual(fresh.provider, original.provider);
});

it('passes over a triage reviewer no runner supports after a decline', async () => {
  await using t = await createTestServices();
  const { original } = await startTriage(t);
  const { reviews, settings, queue } = t.services;
  const providers = await settings.get('providers');
  await settings.update('providers', {
    ...providers,
    mlx: { ...providers.mlx, enabled: true },
  });
  await settings.update('swarm', { fallbacks: ['mlx:local', 'grok'] });
  const first = await finish(t, 'I decline this triage.');
  await reviews.tick();
  await awaitRetry(t, 15000);
  const [fresh] = await queue.list();
  assert.equal(fresh.provider, 'grok');
  assert.notEqual(first.provider, original.provider);
});

it('does not retry an incomplete report hidden by a malformed fence', async () => {
  await using t = await createTestServices();
  const root = await setup(t, { convergence: 'converge' });
  const { settings, reviews, jobs } = t.services;
  await settings.update('swarm', { fallbacks: ['claude'] });
  await reviews.tick();
  await finish(
    t,
    report(head, [])
      .replace('"complete"', '"incomplete"')
      .replace('vespiary-review', 'json')
  );
  await reviews.tick();
  const saved = await jobs.get(root.id);
  assert.equal(saved.autopilot?.status, 'stuck');
});

it('refuses a replacement switched back to the declining provider', async () => {
  await using t = await createTestServices();
  const root = await setup(t, { convergence: 'converge' });
  const { settings, reviews, jobs, queue } = t.services;
  await settings.update('swarm', { fallbacks: ['claude'] });
  await reviews.tick();
  await finish(t, 'I decline this review.');
  await reviews.tick();
  await awaitRetry(t, 15000);
  const [fresh] = await queue.list();
  await queue.setModel(fresh.id, { provider: 'codex' }, by);
  await finish(t, report(head, []));
  await reviews.tick();
  const saved = await jobs.get(root.id);
  assert.equal(saved.autopilot?.approvedSha, undefined);
  assert.equal(saved.autopilot?.history?.at(-1)?.reviewedSha, null);
});
