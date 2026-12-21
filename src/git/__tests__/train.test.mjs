import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

import { control, readLane } from '../merge.mjs';
import { processProject } from '../processor.mjs';
import { incidents } from '../queue-alerts.mjs';
import { digest } from '../queue-policy.mjs';
import { repository } from './merge-repo.mjs';

/** @param {import('#test/types.d.ts').TestServices} t - Manual clock and store */
async function setup(t) {
  const repo = await repository(t.paths.home);
  const { source, head } = repo;
  const ctx = /** @type {import('#src/types.d.ts').ModuleContext} */ (
    /** @type {unknown} */ ({ ...t, isLeader: () => true, log: console })
  );
  const { projects, queue } = t.services;
  const p = await projects.create({
    name: 'demo',
    sourceKind: 'git',
    source,
    defaultBranch: 'main',
    pushBranches: true,
    providerOverrides: { review: { enabled: false }, land: { enabled: true } },
  });
  const actor = { by: 'test' };
  const input = { project: p.id, title: 'work', prompt: 'edit' };
  /** @param {string} resultSummary - Agent response
   * @param {object} metadata - Git evidence */
  async function finish(resultSummary, metadata) {
    const job = await queue.lease({ nodeId: 'node' });
    assert.ok(job);
    await queue.complete(job.id, job.leaseToken, {
      resultSummary,
      metadata: { mergeSource: digest(source), ...metadata },
    });
  }
  /** @param {string} [commit] - Reviewed revision
   * @param {string} [branch] - Published branch
   * @param {string|null} [baseCommit] - Original checkout
   * @param {string} [parentId] - Continued work */
  async function add(
    commit = head,
    branch = 'topic',
    baseCommit = repo.base,
    parentId
  ) {
    const work = await queue.enqueue({ ...input, branch, parentId }, actor);
    await finish('Done', {
      commit,
      baseCommit,
      pushed: true,
      mergeBranch: branch,
    });
    await queue.enqueue(
      { ...input, kind: 'review', parentId: work.id, mode: 'ro' },
      actor
    );
    await finish('APPROVED', { baseCommit: commit });
    await control(ctx, { action: 'add', id: work.id }, 'owner', true);
    return work.id;
  }
  /** @param {string} [id] - Select the processed entry */
  async function step(id) {
    await processProject(ctx, p);
    const lane = await readLane(ctx, p);
    return lane.entries.find(e => e.id === id) ?? lane.entries[0];
  }
  return { ...repo, add, finish, step, ctx, input, actor };
}
/** @param {import('#test/types.d.ts').TestServices} t - Fixture */
async function patches(t) {
  const repo = await setup(t);
  const { run, base } = repo;
  const path = join(t.paths.home, 'content');
  /** @param {string} content - File text
   * @param {string} message - Distinct commit */
  async function commit(content, message) {
    await writeFile(path, content);
    const blob = await run('hash-object', '-w', path);
    await run('read-tree', base);
    await run('update-index', '--add', '--cacheinfo', '100644', blob, 'new');
    const tree = await run('write-tree');
    return run('commit-tree', tree, '-p', base, '-m', message);
  }
  const reviewed = await commit('hello world', 'reviewed');
  const copy = await commit('hello world', 'copy');
  const different = await commit('helloworld', 'different');
  await run('branch', '-f', 'topic', reviewed);
  return { ...repo, reviewed, copy, different };
}

it('keeps absent patches eligible for integration', async () => {
  for (const scenario of ['whitespace', 'revert', 'ancestor revert']) {
    await using t = await createTestServices();
    const { add, step, reviewed, copy, different, base, run } =
      await patches(t);
    await add(reviewed);
    let tip = different;
    if (scenario !== 'whitespace') {
      const tree = await run('rev-parse', `${base}^{tree}`);
      const parent = scenario === 'revert' ? copy : reviewed;
      tip = await run('commit-tree', tree, '-p', parent, '-m', 'revert');
    }
    await run('branch', '-f', 'main', tip);
    const active = await step();
    assert.equal(active.state, 'rebasing', scenario);
  }
});

it('checks the full reviewed range after a pre-enrollment revert', async () => {
  for (const path of ['enrollment', 'sweep', 'report', 'missing base']) {
    await using t = await createTestServices();
    const { add, step, finish, reviewed, base, run } = await patches(t);
    const empty = await run('rev-parse', `${base}^{tree}`);
    const reverted = await run(
      'commit-tree',
      empty,
      '-p',
      reviewed,
      '-m',
      'undo A'
    );
    const blob = await run('hash-object', '-w', '/dev/null');
    /** @param {string} parent - Apply B with or without A */
    async function append(parent) {
      await run('read-tree', parent);
      await run(
        'update-index',
        '--add',
        '--cacheinfo',
        '100644',
        blob,
        'second'
      );
      const tree = await run('write-tree');
      return run('commit-tree', tree, '-p', parent, '-m', 'B');
    }
    const head = await append(reviewed);
    const partial = await append(reverted);
    await run('branch', '-f', 'topic', head);
    await run(
      'branch',
      '-f',
      'main',
      path === 'enrollment' ? partial : reverted
    );
    await add(head, 'topic', path === 'missing base' ? null : base);
    if (path === 'report') {
      const active = await step();
      const integration = await t.services.jobs.get(String(active.integration));
      assert.ok(integration.prompt.includes(base));
    }
    await run('branch', '-f', 'main', partial);
    if (path === 'report') {
      await finish('INTEGRATED\nEQUIVALENCE: COMPLETE', {
        baseCommit: partial,
        commit: partial,
        committed: false,
        commits: 0,
      });
    }
    const result = await step();
    assert.equal(result.state, path === 'report' ? 'failed' : 'rebasing', path);
  }
});

it('preserves independently reviewed deletions across fixOf links', async () => {
  for (const path of ['enrollment', 'sweep', 'report', 'uncertain']) {
    await using t = await createTestServices();
    const { add, step, finish, reviewed, base, run, input, actor } =
      await patches(t);
    const parent = await t.services.queue.enqueue(
      { ...input, branch: 'parent' },
      actor
    );
    await finish('Done', { commit: reviewed, baseCommit: base });
    await run('branch', '-f', 'main', reviewed);
    const blob = await run('rev-parse', `${reviewed}:new`);
    await run('read-tree', base);
    await run('update-index', '--add', '--cacheinfo', '100644', blob, 'second');
    const tree = await run('write-tree');
    const head = await run(
      'commit-tree',
      tree,
      '-p',
      reviewed,
      '-m',
      'replace new'
    );
    await run('branch', '-f', 'topic', head);
    await run('update-index', '--add', '--cacheinfo', '100644', blob, 'new');
    const both = await run('write-tree');
    const tip = await run('commit-tree', both, '-p', head, '-m', 'restore new');
    if (path === 'enrollment') {
      await run('branch', '-f', 'main', tip);
    }
    await add(head, 'topic', path === 'uncertain' ? base : reviewed, parent.id);
    if (path === 'report') {
      await step();
      await finish('INTEGRATED\nEQUIVALENCE: COMPLETE', {
        baseCommit: tip,
        commit: tip,
        committed: false,
        commits: 0,
      });
    }
    await run('branch', '-f', 'main', tip);
    const result = await step();
    assert.equal(result.state, path === 'report' ? 'failed' : 'rebasing', path);
    assert.equal(
      result.reviewedBase,
      path === 'uncertain' ? undefined : reviewed
    );
  }
});

it('requires a complete report and verified tree at the execution tip', async () => {
  const complete = 'INTEGRATED\nEQUIVALENCE: COMPLETE';
  for (const [report, present, accepted] of /** @type {const} */ ([
    [
      'INTEGRATED\nTarget already contains part one but part two is missing',
      true,
      false,
    ],
    [`${complete}\nOnly part one is present`, true, false],
    [complete, false, false],
    [complete, true, true],
  ])) {
    await using t = await createTestServices();
    const { add, step, finish, reviewed, copy, different, run } =
      await patches(t);
    await add(reviewed);
    const first = await step();
    const moved = present ? copy : different;
    await run('branch', '-f', 'main', moved);
    const stillRunning = await step();
    assert.equal(stillRunning.integration, first.integration);
    await finish(report, {
      baseCommit: moved,
      commit: moved,
      committed: false,
      commits: 0,
    });
    const done = await step();
    assert.equal(done.state, accepted ? 'landed-equivalent' : 'failed');
    if (accepted) {
      assert.equal(done.observedBase, moved);
      assert.ok(
        t.eventsOf('alert').some(e => e.data.resolves === 'review.autopilot')
      );
      assert.equal(
        t.eventsOf('alert').some(e => e.data.level === 'warn'),
        false
      );
    }
  }
});
it('backs off checkout mismatches independently of candidate retries', async () => {
  await using t = await createTestServices();
  const { add, step, finish, base } = await setup(t);
  await add();
  for (let i = 0; i < 8; i++) {
    const active = await step();
    assert.equal(active.state, 'rebasing');
    const job = await t.services.jobs.get(String(active.integration));
    assert.equal(job.baseRef, 'main');
    await finish(
      'BLOCKER: The checkout is at 79f4cae3, not the requested base 8890036d',
      { baseCommit: base }
    );
    const retry = await step();
    assert.equal(retry.state, 'waiting');
    assert.equal(retry.retries ?? 0, 0);
    t.clock.advance(150000);
  }
  await step();
  await finish(
    'BLOCKER: The checkout is at 1cb58dda, not the requested 0a93ba92',
    { baseCommit: base }
  );
  const failed = await step();
  assert.equal(failed.state, 'failed');
});
it('retries a transient login failure silently', async () => {
  await using t = await createTestServices();
  const { add, step, finish, base } = await setup(t);
  await add();
  await step();
  await finish('gh could not refresh the login on laptop', {
    baseCommit: base,
  });
  const retry = await step();
  assert.equal(retry.state, 'waiting');
  t.clock.advance(60000);
  const active = await step();
  assert.equal(active.state, 'rebasing');
  assert.equal(
    t.eventsOf('alert').some(e => e.data.level === 'warn'),
    false
  );
});
it('refuses duplicate branches and sweeps a waiting ancestor', async () => {
  await using t = await createTestServices();
  const { add, step, run, head, moved } = await setup(t);
  await add();
  await assert.rejects(add(moved), /branch/i);
  await run('branch', '-f', 'main', head);
  const done = await step();
  assert.equal(done.state, 'landed-equivalent');
  assert.match(String(done.reason), /already/i);
  assert.ok(
    t.eventsOf('alert').some(e => e.data.resolves === 'review.autopilot')
  );
});
it('refuses an equivalent patch with another commit id', async () => {
  await using t = await createTestServices();
  const { add, run, base } = await setup(t);
  const blob = await run('hash-object', '-w', '/dev/null');
  await run('read-tree', base);
  await run('update-index', '--add', '--cacheinfo', '100644', blob, 'new');
  const tree = await run('write-tree');
  const a = await run('commit-tree', tree, '-p', base, '-m', 'a');
  const b = await run('commit-tree', tree, '-p', base, '-m', 'b');
  await run('branch', '-f', 'main', a);
  await run('branch', '-f', 'topic', b);
  await assert.rejects(add(b), /already/i);
});

it('raises one account incident after three attempts and clears it on removal', async () => {
  await using t = await createTestServices();
  const { ctx, add, step, finish, base, moved } = await setup(t);
  const first = await add();
  const second = await add(moved, 'other');
  for (const id of [first, second]) {
    await step(id);
    for (const delay of [60000, 120000, 0]) {
      await finish('gh could not refresh the login on laptop, check the CLI', {
        baseCommit: base,
      });
      const result = await step(id);
      if (!delay) {
        assert.equal(result.state, 'failed');
        break;
      }
      assert.equal(result.retryAt, t.clock.now() + delay);
      const waiting = await step(id);
      assert.equal(waiting.state, 'waiting');
      t.clock.advance(delay);
      await step(id);
    }
  }
  const alerts = t.eventsOf('alert').filter(e => e.data.level === 'warn');
  assert.deepEqual(
    alerts.map(e => e.data.alertTitle),
    ['Re-authorize GitHub on laptop']
  );
  await control(ctx, { action: 'remove', id: first }, 'owner', true);
  assert.ok(!t.eventsOf('alert').some(e => e.data.resolves === 'merge.login'));
  await control(ctx, { action: 'remove', id: second }, 'owner', true);
  assert.ok(t.eventsOf('alert').some(e => e.data.resolves === 'merge.login'));
});

it('keeps genuine conflicts actionable once across manual retries', async () => {
  await using t = await createTestServices();
  const { ctx, add, step, finish, base } = await setup(t);
  await add();
  const first = await step();
  for (let i = 0; i < 2; i++) {
    if (i) {
      await control(ctx, { action: 'retry', id: first.id }, 'owner', true);
      await step();
    }
    await finish('BLOCKER: conflict requires an owner', { baseCommit: base });
    const failed = await step();
    assert.equal(failed.state, 'failed');
  }
  const alerts = t
    .eventsOf('alert')
    .filter(e => e.data.kind === 'merge.failure');
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].data.cta, 'Open job');
  await control(ctx, { action: 'remove', id: first.id }, 'owner', true);
  assert.ok(t.eventsOf('alert').some(e => e.data.resolves === 'merge.failure'));
});

it('warns again when a retried failure needs reconciliation', async () => {
  await using t = await createTestServices();
  const { ctx, add, step, finish, base } = await setup(t);
  const id = await add();
  await step();
  await finish('BLOCKER: conflict', { baseCommit: base });
  await step();
  await control(ctx, { action: 'retry', id }, 'owner', true);
  const entry = await step();
  const lane = {
    name: 'demo',
    key: 'key',
    project: 'demo',
    base: 'main',
    paused: false,
    entries: [entry],
  };
  const next = structuredClone(lane);
  next.entries[0].state = 'unknown: verify';
  await incidents(ctx, lane, next);
  const warnings = t
    .eventsOf('alert')
    .filter(e => e.data.kind === 'merge.failure');
  assert.equal(warnings.length, 2);
  assert.match(String(warnings[1].data.text), /unknown: verify/);
});

it('rebuilds after repeated target advances and stops at the time limit', async () => {
  await using t = await createTestServices();
  const { add, step, finish, base, run } = await setup(t);
  await add();
  let tip = base;
  const tree = await run('rev-parse', `${base}^{tree}`);
  for (let i = 0; i < 5; i++) {
    const current = await step();
    assert.equal(current.base, tip);
    const moved = await run('commit-tree', tree, '-p', tip, '-m', String(i));
    await run('branch', '-f', 'main', moved);
    await finish('INTEGRATED', { baseCommit: tip });
    const next = await step();
    assert.equal(next.state, 'waiting');
    assert.equal(next.rebases, i + 1);
    assert.equal(next.retryAt, t.clock.now() + 5000 * 2 ** i);
    assert.equal(next.retries, undefined);
    t.clock.advance(5000 * 2 ** i);
    tip = moved;
  }
  t.clock.advance(1800000);
  const failed = await step();
  assert.equal(failed.state, 'failed');
  assert.match(String(failed.reason), /30 minutes/);
});
