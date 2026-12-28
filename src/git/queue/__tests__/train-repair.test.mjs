import assert from 'node:assert/strict';
import { it } from 'node:test';

import { recordMetadata } from '#executor/finish.mjs';
import { jobStatusSchema } from '#executor/schemas.mjs';
import { describeExit } from '#executor/wrapper-usage.mjs';
import { codexUsage } from '#providers/codex/parser.mjs';
import { createTestServices } from '#test/services.mjs';

import { control } from '../control.mjs';
import { validateIntegration } from '../evidence.mjs';
import { trainKey } from '../lease.mjs';
import { digest } from '../policy.mjs';
import { reviewTarget, vetted } from '../repair-policy.mjs';
import { approver } from '../standing-grant.mjs';
import { readLane } from '../state.mjs';
import { addFile, patches, setup } from './train-fixture.mjs';

/** @import { TestServices } from '#test/types.d.ts' */
/** @import { Entry } from '../merge.mjs' */

it('queues a single repair only for verified squash conflicts', async () => {
  for (const conflict of [true, false]) {
    await using t = await createTestServices();
    const { add, step, finish, base, run, reviewed, different } =
      await patches(t);
    await add(reviewed);
    await step();
    await run('branch', '-f', 'main', different);
    await step();
    t.clock.advance(5000);
    const retry = await step();
    const job = await t.services.jobs.get(String(retry.integration));
    assert.equal(job.metadata.deterministic, true);
    const result = await run(
      'merge-tree',
      '--write-tree',
      `--merge-base=${base}`,
      'HEAD',
      conflict ? reviewed : 'missing'
    ).catch(error => error.message);
    await finish(result, { baseCommit: different });
    const failed = await step();
    assert.equal(failed.state, 'failed');
    assert.equal(Boolean(failed.fix), conflict, result);
    const again = await step();
    assert.equal(again.fix, failed.fix);
  }
});

it('rejects alias pairs for review and standing approval', () => {
  for (const [first, second] of [
    ['claude:sonnet', 'claude:claude-sonnet-4-6'],
    ['claude:sonnet[1m]', 'opencode:anthropic/claude-sonnet-4-6'],
    ['claude:claude-sonnet-4-6', 'copilot:claude-sonnet-4.6'],
    ['claude:custom', 'codex:custom'],
    ['claude:best', 'claude:haiku'],
    ['claude:opusplan', 'claude:sonnet'],
    ['claude:claude-haiku-4-5', 'claude:claude-haiku-4-5-20251001'],
    ['ollama:qwen3', 'ollama:qwen3:latest'],
    ['codex:gpt-5.4', 'opencode:openai/gpt-5.4'],
  ]) {
    for (const [writer, reviewer] of [
      [first, second],
      [second, first],
    ]) {
      const repair = {
        models: [writer, reviewer],
        policy: '',
        stage: 'verified',
        report: { files: ['a'], hunks: [], intent: '' },
        attempts: [
          {
            target: writer,
            id: 'worker',
            status: 'proposed',
            tokens: 1,
            duration: 1,
          },
        ],
        review: 'review',
        reviewer,
        reviewIdentity: reviewer,
        approved: 'head',
      };
      assert.equal(reviewTarget(repair), undefined, writer);
      assert.equal(vetted(repair, 'head'), false, writer);
    }
  }
});

/** @param {string} model - Sole model in the worker's usage
 * @returns {{model:string, runtimeModel:string}} Executor evidence */
const reported = model => ({ model, runtimeModel: model });

/**
 * @param {string} model - Selected model
 * @param {boolean} identified - Whether the rollout identified the model
 * @returns {Record<string, unknown>} Completion sent to the queue
 */
function codexCompletion(model, identified) {
  const usage = codexUsage({ input_tokens: 10, output_tokens: 5 });
  if (identified) {
    usage.model = model;
  }
  const outcome = describeExit(
    /** @type {any} */ ({ spec: { model, command: 'codex' } }),
    {
      exit: { code: 0, signal: null, spawnError: null },
      setupError: null,
      reason: 'exit',
    },
    {
      usage: [usage],
      sessionId: null,
      isError: false,
      lastError: null,
      finalText: '',
      lastText: '',
      windows: [],
    }
  );
  const status = jobStatusSchema.parse({
    ...outcome,
    resultText: '',
    startedAt: 1,
    finishedAt: 2,
  });
  const job = { createdBy: 'merge-queue', metadata: { hunkOnly: true } };
  /** @type {Record<string, unknown>} */
  const metadata = {};
  recordMetadata(
    /** @type {any} */ ({ state: { job, model } }),
    status,
    metadata
  );
  assert.equal(metadata.model, model);
  return metadata;
}

for (const [
  scenario,
  repairModels,
  writer,
  reviewer,
  allowed,
] of /** @type {const} */ ([
  [
    'Codex writer without rollout identity',
    ['codex:gpt-5.4', 'codex:gpt-5.4-mini'],
    codexCompletion('gpt-5.4', false),
    codexCompletion('gpt-5.4-mini', true),
    false,
  ],
  [
    'Codex reviewer without rollout identity',
    ['codex:gpt-5.4', 'codex:gpt-5.4-mini'],
    codexCompletion('gpt-5.4', true),
    codexCompletion('gpt-5.4-mini', false),
    false,
  ],
  [
    'both Codex rollout identities missing',
    ['codex:gpt-5.4', 'codex:gpt-5.4-mini'],
    codexCompletion('gpt-5.4', false),
    codexCompletion('gpt-5.4-mini', false),
    false,
  ],
  [
    'both Codex rollout identities present',
    ['codex:gpt-5.4', 'codex:gpt-5.4-mini'],
    codexCompletion('gpt-5.4', true),
    codexCompletion('gpt-5.4-mini', true),
    true,
  ],
  [
    'equivalent tags',
    ['ollama:qwen3:latest', 'ollama:qwen3:8b'],
    reported('qwen3:latest'),
    reported('qwen3:8b'),
    false,
  ],
  [
    'same reported model',
    ['claude:sonnet', 'claude:opus'],
    reported('claude-opus-4-6'),
    reported('claude-opus-4-6'),
    false,
  ],
  [
    'reviewer mismatch',
    ['claude:sonnet', 'claude:opus'],
    reported('claude-sonnet-4-6'),
    reported('claude-haiku-4-5'),
    false,
  ],
  [
    'conflicting completion evidence',
    ['claude', 'codex'],
    reported('claude-sonnet-4-6'),
    { model: 'gpt-5.4', runtimeModel: 'gpt-5.4-mini' },
    false,
  ],
  [
    'writer fallback',
    ['claude', 'codex'],
    { model: 'claude-sonnet-4-6', repairModel: 'claude-sonnet-4-6' },
    reported('gpt-5.4'),
    false,
  ],
  [
    'reviewer fallback',
    ['claude', 'codex'],
    reported('claude-sonnet-4-6'),
    { model: 'gpt-5.4', repairModel: 'gpt-5.4' },
    false,
  ],
  [
    'distinct releases',
    ['claude:sonnet', 'claude:opus'],
    reported('claude-sonnet-4-6'),
    reported('claude-opus-4-6'),
    true,
  ],
])) {
  it(`requires independent execution identities for standing repair approval (${scenario})`, async () => {
    await using t = await createTestServices();
    const { ctx, p, add, run, step, finish, moved, head } = await setup(t, {
      approvalMode: 'standing',
      autoLandAfterRepair: true,
      requireLightweightReview: true,
      checks: [['npm', 'test']],
      repairModels,
    });
    await control(ctx, { action: 'grant', id: p.id }, 'person:operator', true);
    await add();
    await run('branch', '-f', 'main', moved);
    await step();
    const hunk = {
      path: 'a',
      before: '',
      after: '',
      main: 'one',
      incoming: 'two',
    };
    const replay = { files: ['a'], intent: 'both', hunks: [hunk] };
    await finish('INTEGRATED', { baseCommit: moved, committed: false, replay });
    const start = await step();
    assert.ok(start.repair?.active, start.reason);
    await finish('["one two"]', writer);
    const applying = await step();
    assert.ok(applying.integration, applying.reason);
    await finish('INTEGRATED', {
      baseCommit: moved,
      commit: head,
      committed: true,
      pushed: true,
      commits: 1,
      mergeBranch: 'candidate',
      replay: {
        ...replay,
        hunks: [{ ...hunk, resolution: 'one two' }],
        comparison: 'combined',
        equivalent: false,
      },
    });
    let entry = await step();
    if (entry.repair?.review) {
      await finish('APPROVED', reviewer);
      entry = await step();
    }
    if (allowed) {
      entry = await step();
      assert.equal(entry.state, 'checking', entry.reason);
      await finish('', { baseCommit: head, mergeReport: ['ok'] });
      entry = await step();
      assert.equal(entry.state, 'landing', entry.reason);
    } else {
      assert.equal(entry.state, 'failed', entry.reason ?? scenario);
      assert.match(String(entry.reason), /model|worker/i);
    }
    assert.ok(entry.repair);
    assert.equal(vetted(entry.repair, head), allowed);
    if (allowed) {
      const repair = entry.repair;
      const [attempt] = repair.attempts;
      const legacyReview = {
        ...repair,
        reviewModel: repair.reviewRuntimeModel,
        reviewRuntimeModel: undefined,
      };
      assert.equal(vetted(legacyReview, head), false);
      const legacy = {
        ...attempt,
        reported: attempt.runtimeModel,
        runtimeModel: undefined,
      };
      assert.equal(vetted({ ...repair, attempts: [legacy] }, head), false);
      const prefix = {
        ...repair,
        prefix: ['saved'],
        attempts: [legacy, attempt],
      };
      assert.equal(vetted(prefix, head), false);
    }
  });
}

/** @param {TestServices} t - Test clock and services
 * @param {Awaited<ReturnType<typeof setup>>} repo - Active train
 * @param {string} scenario - Expected outcome
 * @returns {Promise<boolean>} Whether checks should start */
async function reviewRepair(t, { step, finish }, scenario) {
  const timeout = scenario.endsWith('timeout');
  if (scenario !== 'manual') {
    const reviewing = await step();
    if (scenario === 'limited') {
      assert.equal(reviewing.state, 'failed');
      assert.match(String(reviewing.reason), /review model/);
      assert.equal(reviewing.repair?.review, undefined);
      return false;
    }
    assert.ok(reviewing.repair?.review, reviewing.reason);
    const reviewer = await t.services.jobs.get(reviewing.repair.review);
    assert.equal(reviewer.provider, timeout ? 'codex' : 'claude');
    if (timeout) {
      assert.equal(reviewer.model, 'gpt-5.4');
    }
    if (scenario === 'review timeout') {
      t.clock.advance(901000);
      await step();
      const stopped = await step();
      assert.equal(stopped.state, 'failed');
      assert.match(String(stopped.reason), /review.*retry integration/i);
      return false;
    }
    await finish(
      'APPROVED',
      reported(timeout ? 'gpt-5.4' : 'claude-sonnet-4-6')
    );
    await step();
  }
  return true;
}

for (const scenario of [
  'retry',
  'worker timeout',
  'review timeout',
  'disabled',
  'exhausted',
  'limited',
  'manual',
]) {
  it(`verifies hunk workers and queue policy (${scenario})`, async () => {
    await using t = await createTestServices();
    const timeout = scenario.endsWith('timeout');
    let repairModels =
      scenario === 'limited' ? ['codex:mini', 'codex'] : ['claude', 'codex'];
    if (timeout) {
      repairModels = ['claude', 'codex:gpt-5.4-mini', 'codex:gpt-5.4'];
    }
    const repo = await setup(t, {
      checks: [['npm', 'test']],
      repairModels,
      requireLightweightReview: scenario !== 'manual',
      approvalMode: scenario === 'manual' ? 'standing' : 'per-entry',
      maxRepairAttempts: scenario === 'exhausted' ? 1 : 2,
    });
    const { p, add, step, finish, head, run } = repo;
    if (scenario === 'manual') {
      await control(
        repo.ctx,
        { action: 'grant', id: p.id },
        'person:operator',
        true
      );
    }
    // A diverged target needs integration instead of a fast-forward.
    const base = repo.moved;
    await add();
    await run('branch', '-f', 'main', base);
    await step();
    const hunk = {
      path: 'a',
      before: '',
      after: '',
      main: 'one',
      incoming: 'two',
    };
    const replay = { files: ['a'], intent: 'both', hunks: [hunk] };
    await finish('INTEGRATED', { baseCommit: base, committed: false, replay });
    const start = await step();
    assert.ok(start.repair?.active, start.reason);
    const worker = await t.services.jobs.get(start.repair.active);
    assert.equal(worker.mode, 'ro');
    assert.equal(worker.provider, repairModels[0].split(':')[0]);
    if (scenario === 'disabled') {
      await t.services.projects.update(p.id, {
        providerOverrides: { land: { enabled: true, conflicts: false } },
      });
      const next = await t.services.queue.lease({ nodeId: 'node' });
      assert.equal(next, null);
      return;
    }
    if (timeout) {
      t.clock.advance(181000);
      await step();
    } else {
      await finish('invalid', {});
    }
    const next = await step();
    if (scenario === 'exhausted') {
      assert.equal(next.state, 'failed');
      assert.match(String(next.reason), /exhausted/);
      await step();
      const requests = await t.services.requests.listOpen();
      assert.deepEqual(requests, []);
      const alerts = t.eventsOf('alert').map(e => e.data.kind);
      assert.ok(alerts.includes('merge.failure'));
      assert.equal(next.fix, undefined);
      return;
    }
    assert.equal(next.repair?.attempts[1].target, repairModels[1], next.reason);
    await finish('["one two"]', reported(timeout ? 'gpt-5.4-mini' : 'gpt-5.4'));
    const applying = await step();
    const job = await t.services.jobs.get(String(applying.integration));
    assert.deepEqual(job.metadata.answers, ['one two'], applying.reason);
    await finish('INTEGRATED', {
      baseCommit: base,
      commit: head,
      committed: true,
      pushed: true,
      commits: 1,
      mergeBranch: 'candidate',
      replay: {
        ...replay,
        hunks: [{ ...hunk, resolution: 'one two' }],
        comparison: 'combined',
        equivalent: scenario === 'manual',
      },
    });
    const proceed = await reviewRepair(t, repo, scenario);
    if (!proceed) {
      return;
    }
    const checking = await step();
    assert.equal(checking.state, 'checking', checking.reason);
    await finish('', { baseCommit: head, mergeReport: ['ok'] });
    const verified = await step();
    assert.equal(verified.state, 'needs decision', verified.reason);
    assert.equal(verified.repair?.verified?.head, head);
  });
}

it('refuses a repaired rebase that was compared only as a whole', () => {
  const [base, head, commit] = ['a', 'b', 'c'].map(s => s.repeat(40));
  const entry = /** @type {Entry} */ (
    /** @type {unknown} */ ({ base, head, reviewedBase: base })
  );
  const replay = { files: [], hunks: [], intent: '', equivalent: false };
  /**
   * @param {object} report - Replay evidence
   * @returns {void}
   */
  const validate = report =>
    validateIntegration(
      /** @type {any} */ ({
        state: 'succeeded',
        resultSummary: 'INTEGRATED',
        metadata: {
          deterministic: true,
          reviewedBase: base,
          mergeHead: head,
          committed: true,
          pushed: true,
          commits: 2,
          commit,
          baseCommit: base,
          mergeBranch: 'candidate',
          mergeSource: 'source',
          replay: report,
        },
      }),
      entry,
      'source',
      'rebase'
    );
  assert.throws(() => validate(replay), /not compared commit by commit/);
  validate({ ...replay, applied: [head] });
  assert.equal(entry.candidate, commit);
});

it('limits standing grants to vetted repairs', () => {
  const entry = {
    id: 'a',
    priority: 0,
    review: 'r',
    head: 'head',
    reviewedAt: 10,
    depends: [],
    state: 'needs decision',
    candidate: 'new',
  };
  const policy = /** @type {const} */ ({
    approvalMode: 'standing',
    autoLandAfterRepair: true,
  });
  const strict = { ...policy, autoLandAfterRepair: false };
  const lane = {
    name: 'demo',
    key: 'key',
    terms: 't',
    project: 'demo',
    base: 'main',
    paused: false,
    entries: [entry],
    grant: { actor: 'owner', since: 0, until: 20 },
  };
  /** @param {Parameters<typeof approver>[3]} rules - Queue settings
   * @param {Entry} work - Tested work
   * @returns {boolean}
   */
  const granted = (rules, work) => approver(lane, work, 15, rules) === 'owner';
  /** @param {boolean} equivalent - Patch comparison
   * @param {string} [approved] - Commit seen by the reviewer
   * @returns {Entry}
   */
  const repaired = (equivalent, approved) => ({
    ...entry,
    repair: {
      policy: '',
      models: ['codex'],
      review: 'review',
      reviewer: 'codex',
      reviewIdentity: 'codex',
      reviewRuntimeModel: 'gpt-5.4',
      stage: 'verified',
      attempts: [],
      report: { files: [], intent: '', hunks: [], equivalent },
      approved,
    },
  });
  assert.equal(granted(policy, repaired(false)), false);
  assert.equal(granted(policy, repaired(false, 'old')), false);
  assert.equal(granted(policy, repaired(false, 'new')), true);
  assert.equal(granted(policy, repaired(true)), true);
  assert.equal(granted(strict, repaired(true)), false);
  assert.equal(granted(strict, entry), true);
  const work = repaired(true);
  assert.ok(work.repair);
  work.repair.attempts.push({
    target: 'codex',
    effective: 'codex',
    runtimeModel: 'gpt-5.4',
    id: 'worker',
    status: 'proposed',
    tokens: 10,
    duration: 1,
  });
  assert.equal(granted(policy, work), false);
  work.repair.approved = work.candidate;
  assert.equal(granted(policy, work), false);
  work.repair.models.push('claude');
  delete work.repair.reviewer;
  assert.equal(granted(policy, work), false);
  work.repair.reviewer = 'claude';
  assert.equal(granted(policy, work), false);
  work.repair.reviewIdentity = 'claude';
  assert.equal(granted(policy, work), false);
  work.repair.reviewRuntimeModel = 'claude-sonnet-4-6';
  assert.equal(granted(policy, work), true);
});

it('records a regeneration as the integration worker of its entry', async () => {
  await using t = await createTestServices();
  const { p, add, step, finish, head, moved, run } = await setup(t, {
    checks: [['npm', 'test']],
  });
  const id = await add();
  await run('branch', '-f', 'main', moved);
  const active = await step(id);
  await finish('INTEGRATED', {
    baseCommit: moved,
    commit: head,
    committed: true,
    pushed: true,
    commits: 1,
    mergeBranch: 'candidate',
    replay: {
      files: ['package-lock.json'],
      intent: 'both',
      hunks: [],
      generate: true,
    },
  });
  const entry = await step(id);
  assert.equal(entry.repair?.stage, 'regenerating', entry.reason);
  assert.notEqual(entry.integration, active.integration);
  const key = trainKey(digest(p.source), 'main', id);
  const worker = await t.services.kv.get('merge.train', key);
  assert.equal(worker, entry.integration);
  const { metadata } = await t.services.jobs.get(String(worker));
  assert.equal(metadata.requireSignature, false);
});

for (const scenario of ['unlanded parent', 'before upgrade']) {
  it(`refuses a rebased candidate without conflict repair (${scenario})`, async () => {
    await using t = await createTestServices();
    const repo = await setup(t, {
      approvalMode: 'standing',
      conflicts: false,
      mergeMethod: 'rebase',
    });
    const { add, step, run, base, moved, finish, ctx, p } = repo;
    await control(ctx, { action: 'grant', id: p.id }, 'person:operator', true);
    const b = await addFile(repo, base, 'b');
    const c = await addFile(repo, b, 'c');
    await run('branch', '-f', 'main', moved);
    const id = await add(c, 'c', b);
    const active = await step(id);
    const job = await t.services.jobs.get(String(active.integration));
    assert.equal(job.metadata.reviewedBase, b);
    assert.equal(job.metadata.deterministic, true);
    await run('branch', '-D', 'b', 'c');
    await run('branch', 'c', c);
    const parent = await addFile(repo, moved, 'b');
    const commit = await run(
      'commit-tree',
      `${c}^{tree}`,
      '-p',
      parent,
      '-m',
      'c'
    );
    await run('branch', 'candidate', commit);
    await finish('INTEGRATED', {
      baseCommit: moved,
      commit,
      committed: true,
      pushed: true,
      commits: 2,
      mergeBranch: 'candidate',
    });
    await step(id);
    const landing = await step(id);
    assert.equal(landing.state, 'landing', landing.reason);
    if (scenario === 'before upgrade') {
      const { metadata } = await t.services.jobs.get(job.id);
      metadata.deterministic = false;
      await t.store.run('UPDATE jobs SET metadata=? WHERE id=?', [
        JSON.stringify(metadata),
        job.id,
      ]);
    }
    const refused = await step(id);
    assert.equal(refused.state, 'failed');
    assert.match(
      String(refused.reason),
      scenario === 'before upgrade'
        ? /mismatched reviewed range/
        : /outside the reviewed range/
    );
    const main = await run('rev-parse', 'main');
    assert.equal(main, moved);
  });
}

it('defers a rejected speculative repair until its predecessor changes', async () => {
  await using t = await createTestServices();
  const { add, step, finish, base, head, moved, run, ctx, p } = await setup(t, {
    checks: [['npm', 'test']],
    repairModels: ['claude', 'codex'],
    maxRepairAttempts: 1,
  });
  await run('branch', 'other', moved);
  const first = await add();
  const id = await add(moved, 'other');
  await step(id);
  const hunk = {
    path: 'a',
    before: '',
    after: '',
    main: 'one',
    incoming: 'two',
  };
  const replay = { files: ['a'], intent: 'both', hunks: [hunk] };
  await finish('INTEGRATED', { baseCommit: head, committed: false, replay });
  await finish('', { baseCommit: head, mergeReport: ['ok'] });
  await step(id);
  await finish('["one two"]', reported('claude-sonnet-4-6'));
  await step(id);
  await finish('INTEGRATED', {
    baseCommit: head,
    commit: moved,
    committed: true,
    pushed: true,
    commits: 1,
    mergeBranch: 'candidate',
    replay: {
      ...replay,
      hunks: [{ ...hunk, resolution: 'one two' }],
      comparison: 'combined',
      equivalent: false,
    },
  });
  const reviewing = await step(id);
  assert.ok(reviewing.repair?.review, reviewing.reason);
  await finish('BLOCKER', {});
  for (let i = 0; i < 3; i++) {
    const entry = await step(id);
    assert.equal(entry.state, 'rebasing');
    assert.equal(entry.deferred, head);
    // The rejected review stays recorded for the verdict after promotion.
    assert.equal(entry.repair?.active, reviewing.repair.review);
    const next = await t.services.queue.lease({ nodeId: 'node' });
    assert.equal(next, null, 'dispatched another worker');
  }
  await control(
    ctx,
    { action: 'approve', id: first, candidate: head, expected: base },
    'person:operator',
    true
  );
  await step(first);
  const landed = await step(first);
  assert.equal(landed.state, 'landed', landed.reason);
  const failed = await step(id);
  assert.equal(failed.state, 'failed');
  assert.match(String(failed.reason), /attempts exhausted/);
  await control(ctx, { action: 'retry', id }, 'owner', true);
  const lane = await readLane(ctx, p);
  const retried = lane.entries.find(e => e.id === id);
  assert.equal(retried?.deferred, undefined);
  assert.equal(retried?.repair, undefined);
});

it('follows a recovered fix to the branch that holds it', async () => {
  for (const stored of ['recovered', 'before upgrade']) {
    await using t = await createTestServices();
    const { step, run, base, head, input, actor, finish, ctx } = await setup(t);
    const { jobs, queue } = t.services;
    const work = await queue.enqueue(input, actor);
    await run('branch', 'parent', base);
    await finish('Done', {
      commit: head,
      baseCommit: base,
      pushed: false,
      mergeBranch: 'parent',
    });
    const done = await jobs.get(work.id);
    const sent = await jobs.recordPush(done, null, { branch: 'topic' });
    assert.equal(sent.branch, 'topic');
    assert.equal(sent.metadata.mergeBranch, 'topic');
    if (stored === 'before upgrade') {
      await t.store.run('UPDATE jobs SET metadata=? WHERE id=?', [
        JSON.stringify({ ...sent.metadata, mergeBranch: 'parent' }),
        work.id,
      ]);
    }
    await queue.enqueue(
      { ...input, kind: 'review', parentId: work.id, mode: 'ro' },
      actor
    );
    await finish('APPROVED', { baseCommit: head });
    await control(ctx, { action: 'add', id: work.id }, 'owner', true);
    const entry = await step(work.id);
    assert.equal(entry.sourceBranch, 'topic', stored);
    assert.equal(entry.state, 'checking', entry.reason);
  }
});
