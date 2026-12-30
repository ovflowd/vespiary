import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

import { control } from '../control.mjs';
import { validateIntegration } from '../evidence.mjs';
import { trainKey } from '../lease.mjs';
import { digest } from '../policy.mjs';
import { reviewTarget, vetted } from '../repair-policy.mjs';
import { approver } from '../standing-grant.mjs';
import { readLane } from '../state.mjs';
import { summary as mergeQueueSummary } from '../summary.mjs';
import { addFile, patches, setup } from './train-fixture.mjs';

/** @import { TestServices } from '#test/types.d.ts' */
/** @import { Entry } from '../merge.mjs' */

for (const stage of ['first repair', 'retry after an invalid answer']) {
  it(`queues the ${stage} while the only Ollama slot is occupied`, async () => {
    await using t = await createTestServices();
    const { queue, nodes, jobs } = t.services;
    const { add, run, step, finish, moved, input } = await setup(t, {
      requireLightweightReview: false,
      checks: [['npm', 'test']],
      repairModels: ['ollama:qwen:8b'],
      maxRepairAttempts: 2,
    });
    const worker = await nodes.register({
      id: 'node',
      name: 'worker',
      role: 'member',
      version: '1',
      platform: 'linux',
    });
    await nodes.heartbeat(worker.id, { stats: { arch: 'x64' } });
    await add();
    await run('branch', '-f', 'main', moved);
    await step();
    const replay = {
      files: ['a'],
      intent: 'both',
      hunks: [
        { path: 'a', before: '', after: '', main: 'one', incoming: 'two' },
      ],
    };
    await finish('INTEGRATED', { baseCommit: moved, committed: false, replay });
    const retry = stage === 'retry after an invalid answer';
    const offer = { nodeId: worker.id, providerLimits: { ollama: 1 } };
    if (retry) {
      const first = await step();
      const lease = await queue.lease(offer);
      assert.ok(lease);
      assert.equal(lease.id, first.repair?.active);
      await queue.complete(lease.id, lease.leaseToken, {
        resultSummary: 'not JSON',
      });
    }
    const unrelated = await queue.enqueue(
      { ...input, mode: 'ro', provider: 'ollama', model: 'qwen:8b' },
      { by: 'test' }
    );
    const occupied = await queue.lease(offer);
    assert.ok(occupied);
    assert.equal(occupied.id, unrelated.id);
    const repairing = await step();
    assert.equal(repairing.state, 'rebasing', repairing.reason);
    const repair = repairing.repair;
    assert.ok(repair?.active, repairing.reason);
    assert.deepEqual(
      repair.attempts.map(attempt => attempt.status),
      retry ? ['invalid', 'running'] : ['running']
    );
    const held = await queue.lease(offer);
    assert.equal(held, null);
    const queued = await jobs.get(repair.active);
    assert.equal(queued.state, 'queued');
    const reason = await queue.jobHold(repair.active, [worker]);
    assert.match(reason ?? '', /no free provider slot/);
    const summary = await queue.holds([worker]);
    assert.equal(summary.total, 1);
    await queue.complete(occupied.id, occupied.leaseToken, {});
    const resumed = await queue.lease(offer);
    assert.equal(resumed?.id, repair.active);
    assert.equal(resumed.provider, 'ollama');
  });
}

for (const stage of ['first repair', 'retry after an invalid answer']) {
  it(`defers the ${stage} while the only Ollama worker is unavailable`, async () => {
    await using t = await createTestServices();
    const { queue, nodes, jobs } = t.services;
    const { add, run, step, finish, moved, ctx, p } = await setup(t, {
      requireLightweightReview: false,
      checks: [['npm', 'test']],
      repairModels: ['ollama:qwen:8b'],
      maxRepairAttempts: 2,
    });
    const worker = await nodes.register({
      id: 'node',
      name: 'worker',
      role: 'member',
      version: '1',
      platform: 'linux',
    });
    await nodes.heartbeat(worker.id, { stats: { arch: 'x64' } });
    await add();
    await run('branch', '-f', 'main', moved);
    await step();
    await finish('INTEGRATED', {
      baseCommit: moved,
      committed: false,
      replay: {
        files: ['a'],
        intent: 'both',
        hunks: [
          { path: 'a', before: '', after: '', main: 'one', incoming: 'two' },
        ],
      },
    });
    const retry = stage === 'retry after an invalid answer';
    const attempts = retry ? ['invalid'] : [];
    if (retry) {
      const first = await step();
      assert.ok(first.repair?.active, first.reason);
      await finish('not JSON', {});
    }
    const down = await queue.lease({
      nodeId: worker.id,
      unavailable: { ollama: 'is unavailable' },
    });
    assert.equal(down, null);
    for (let pass = 0; pass < 2; pass++) {
      const waiting = await step();
      assert.equal(waiting.state, 'rebasing', waiting.reason);
      assert.equal(waiting.repair?.stage, 'waiting for repair worker');
      assert.equal(waiting.repair.active, undefined);
      assert.deepEqual(
        waiting.repair.attempts.map(a => a.status),
        attempts
      );
    }
    const lane = await readLane(ctx, p);
    assert.equal(
      mergeQueueSummary(lane, t.clock.now())[0].status,
      'In progress · waiting for repair worker'
    );
    await queue.lease({ nodeId: worker.id, unavailable: {} });
    const resumed = await step();
    assert.ok(resumed.repair?.active, resumed.reason);
    assert.deepEqual(
      resumed.repair.attempts.map(a => a.status),
      [...attempts, 'running']
    );
    const job = await jobs.get(resumed.repair.active);
    assert.equal(job.provider, 'ollama');
    if (retry) {
      assert.match(job.prompt, /reply was not a JSON array/);
    }
    const leased = await queue.lease({ nodeId: worker.id, unavailable: {} });
    assert.equal(leased?.id, job.id);
  });
}

for (const outage of ['is signed out', 'is unavailable']) {
  it(`keeps a proposed repair while its only reviewer ${outage}`, async () => {
    await using t = await createTestServices();
    const { queue, nodes } = t.services;
    const { add, run, step, finish, moved, head } = await setup(t, {
      requireLightweightReview: true,
      checks: [['npm', 'test']],
      repairModels: ['codex', 'claude'],
      maxRepairAttempts: 1,
    });
    const worker = await nodes.register({
      id: 'node',
      name: 'worker',
      role: 'member',
      version: '1',
    });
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
    await step();
    await finish('["one two"]', reported('gpt-5.4'));
    const applying = await step();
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
    await queue.lease({ nodeId: worker.id, unavailable: { claude: outage } });
    for (let poll = 0; poll < 2; poll++) {
      const waiting = await step();
      assert.equal(waiting.state, 'rebasing', waiting.reason);
      assert.equal(waiting.integration, applying.integration);
      assert.equal(waiting.repair?.stage, 'waiting for reviewer');
      assert.deepEqual(
        waiting.repair.attempts.map(attempt => attempt.status),
        ['proposed']
      );
    }
    await queue.lease({ nodeId: worker.id, unavailable: {} });
    const reviewing = await step();
    assert.equal(reviewing.repair?.reviewer, 'claude');
    await finish('APPROVED', reported('claude-sonnet-4-6'));
    const accepted = await step();
    assert.equal(accepted.repair?.approved, head);
    assert.equal(accepted.repair.attempts.length, 1);
  });
}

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
 * @returns {{model:string, repairModel:string}} Executor evidence */
const reported = model => ({ model, repairModel: model });

for (const [
  scenario,
  repairModels,
  writer,
  reviewer,
  allowed,
] of /** @type {const} */ ([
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
    { model: 'gpt-5.4', repairModel: 'gpt-5.4-mini' },
    false,
  ],
  [
    'writer fallback',
    ['claude', 'codex'],
    { model: 'claude-sonnet-4-6' },
    reported('gpt-5.4'),
    false,
  ],
  [
    'reviewer fallback',
    ['claude', 'codex'],
    reported('claude-sonnet-4-6'),
    { model: 'gpt-5.4' },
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
    if (scenario === 'equivalent tags') {
      // Neither model could ever pass the review, so none is asked.
      assert.equal(start.state, 'failed', start.reason);
      assert.match(String(start.reason), /eligible review model/);
      return;
    }
    assert.ok(start.repair?.active, start.reason);
    await finish('["one two"]', writer);
    const applying = await step();
    if (applying.repair?.attempts[0]?.status === 'invalid') {
      // The next model is asked instead of reviewing an unconfirmed answer.
      assert.equal(allowed, false);
      assert.equal(applying.repair.attempts.length, 2, applying.reason);
      assert.equal(vetted(applying.repair, head), false);
      return;
    }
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
      assert.equal(entry.repair?.approved, undefined, entry.reason);
      assert.deepEqual(entry.repair?.unfit, [repairModels[1]], entry.reason);
    }
    assert.ok(entry.repair);
    assert.equal(vetted(entry.repair, head), allowed);
    if (allowed) {
      const repair = entry.repair;
      const [attempt] = repair.attempts;
      assert.equal(vetted({ ...repair, reviewModel: undefined }, head), false);
      const legacy = { ...attempt, reported: undefined };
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

/** @param {string} scenario - Expected outcome
 * @returns {string[]} Repair models of the project */
function ladder(scenario) {
  if (scenario.endsWith('timeout')) {
    return ['claude', 'codex:gpt-5.4-mini', 'codex:gpt-5.4'];
  }
  return scenario === 'limited' ? ['codex:mini', 'codex'] : ['claude', 'codex'];
}

/** @param {TestServices} t - Test clock and services
 * @param {Awaited<ReturnType<typeof setup>>} repo - Active train
 * @param {string} scenario - Expected outcome
 * @returns {Promise<boolean>} Whether checks should start */
async function reviewRepair(t, { step, finish }, scenario) {
  const timeout = scenario.endsWith('timeout');
  if (scenario !== 'manual') {
    const reviewing = await step();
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
    const repairModels = ladder(scenario);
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
    if (scenario === 'limited') {
      // Neither model could be told apart from the other, so none is asked.
      assert.equal(start.state, 'failed', start.reason);
      assert.match(String(start.reason), /review model/);
      assert.equal(start.repair?.active, undefined);
      return;
    }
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
      // The stopped repair hands the conflict to one fix job.
      const after = await step();
      assert.ok(after.fix, after.reason);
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

for (const approvalMode of /** @type {const} */ (['standing', 'automatic'])) {
  it(`limits ${approvalMode} grants to vetted repairs`, () => {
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
      approvalMode,
      autoLandAfterRepair: true,
      checks: [['npm', 'test']],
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
      grant: {
        automatic: approvalMode === 'automatic',
        actor: 'owner',
        since: 0,
        until: 20,
      },
    };
    /** @param {Parameters<typeof approver>[3]} rules - Queue settings
     * @param {Entry} work - Tested work
     * @returns {boolean}
     */
    const granted = (rules, work) =>
      approver(lane, work, 15, rules) === 'owner';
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
        reviewModel: 'gpt-5.4',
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
      reported: 'gpt-5.4',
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
    work.repair.reviewModel = 'claude-sonnet-4-6';
    assert.equal(granted(policy, work), true);
  });
}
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
