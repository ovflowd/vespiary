import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { backfill } from '#store/migrations/063_merge_queue.mjs';
import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { validateIntegration } from '../evidence.mjs';
import { fastForward } from '../fast-forward.mjs';
import { generateSshKey, keyTools } from '../keys.mjs';
import { control, readLane, saveLane } from '../merge.mjs';
import { processProject } from '../processor.mjs';
import { incidents } from '../queue-alerts.mjs';
import { leased, leaseKey, trainKey } from '../queue-lease.mjs';
import { digest } from '../queue-policy.mjs';
import { allowGrant } from '../repair-policy.mjs';
import { repository } from './merge-repo.mjs';

/** @param {import('#test/types.d.ts').TestServices} t - Manual clock and store
 * @param {object} [policy] - Additional settings */
async function setup(t, policy = {}) {
  const repo = await repository(t.paths.home);
  const { source, head } = repo;
  const ctx = /** @type {import('#src/types.d.ts').ModuleContext} */ (
    /** @type {unknown} */ ({
      ...t,
      isLeader: () => true,
      verifyLeader: async () => true,
      log: console,
    })
  );
  const { projects, queue } = t.services;
  const p = await projects.create({
    name: 'demo',
    sourceKind: 'git',
    source,
    defaultBranch: 'main',
    pushBranches: true,
    providerOverrides: {
      review: { enabled: false },
      land: { enabled: true, requireSignature: false, ...policy },
    },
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
   * @param {{parentId?:string,depends?:string[]}} [links] - Continued work and queue dependencies */
  async function add(
    commit = head,
    branch = 'topic',
    baseCommit = repo.base,
    { parentId, depends } = {}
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
    await control(ctx, { action: 'add', id: work.id, depends }, 'owner', true);
    return work.id;
  }
  /** @param {string} [id] - Select the processed entry */
  async function step(id) {
    await processProject(ctx, p);
    const lane = await readLane(ctx, p);
    return lane.entries.find(e => e.id === id) ?? lane.entries[0];
  }
  return { ...repo, p, add, finish, step, ctx, input, actor };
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

/** @param {import('#test/types.d.ts').TestServices} t - Diverged target fixture */
async function diverged(t) {
  const repo = await setup(t);
  const tree = await repo.run('rev-parse', `${repo.base}^{tree}`);
  const base = await repo.run(
    'commit-tree',
    tree,
    '-p',
    repo.base,
    '-m',
    'external'
  );
  await repo.run('branch', '-f', 'main', base);
  return { ...repo, base, original: repo.base };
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

it('keeps the full reviewed range when a continuation supersedes queued work', async () => {
  for (const path of ['admission', 'sweep', 'report', 'retry', 'unknown']) {
    await using t = await createTestServices();
    const { add, step, finish, reviewed, base, run, moved, ctx, p } =
      await patches(t);
    const parent = await add(
      reviewed,
      'topic',
      path === 'unknown' ? null : base
    );
    const blob = await run('rev-parse', `${reviewed}:new`);
    /** @param {string} start - Include only this parent's files plus extra. */
    async function extra(start) {
      await run('read-tree', start);
      await run(
        'update-index',
        '--add',
        '--cacheinfo',
        '100644',
        blob,
        'extra'
      );
      const tree = await run('write-tree');
      return run('commit-tree', tree, '-p', start, '-m', 'add extra');
    }
    const child = await extra(reviewed);
    const partial = await extra(base);
    await run('branch', 'fix', child);
    const delayed = path === 'report' || path === 'retry';
    if (path !== 'sweep') {
      await run('branch', '-f', 'main', delayed ? moved : partial);
    }
    const id = await add(child, 'fix', reviewed, { parentId: parent });
    const lane = await readLane(ctx, p);
    assert.equal(lane.entries.find(e => e.id === parent)?.supersededBy, id);
    if (delayed) {
      await step(id);
      await run('branch', '-f', 'main', partial);
      const checkout = path === 'report' ? partial : moved;
      await finish('INTEGRATED\nEQUIVALENCE: COMPLETE', {
        baseCommit: checkout,
        commit: checkout,
        committed: false,
        commits: 0,
      });
    }
    if (path === 'sweep') {
      // Restore an entry persisted with the old incremental boundary.
      const saved = structuredClone(lane);
      const repair = saved.entries.find(e => e.id === id);
      assert.ok(repair);
      repair.reviewedBase = reviewed;
      await saveLane(ctx, lane, saved);
      await run('branch', '-f', 'main', partial);
    }
    let entry = await step(id);
    if (path === 'retry') {
      t.clock.advance(5000);
      entry = await step(id);
    }
    assert.equal(entry.state, path === 'report' ? 'failed' : 'rebasing', path);
    const job = await t.services.jobs.get(String(entry.integration));
    assert.equal(
      job.metadata.reviewedBase,
      path === 'unknown' ? undefined : base
    );
    assert.equal(job.metadata.deterministic, path !== 'unknown');
  }
});

/** @param {Awaited<ReturnType<typeof patches>>} repo - Reviewed parent
 * @param {boolean} queued - Parent already admitted
 * @param {boolean} retry - Start on a divergent target */
async function deletion(repo, queued, retry) {
  const { add, reviewed, base, run, input, actor, finish, moved } = repo;
  let parentId;
  if (queued) {
    parentId = await add(reviewed);
  } else {
    const parent = await repo.ctx.services.queue.enqueue(
      { ...input, branch: 'parent' },
      actor
    );
    await finish('Done', { commit: reviewed, baseCommit: base });
    parentId = parent.id;
  }
  await run('branch', '-f', 'main', retry ? moved : reviewed);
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
  await run('branch', '-f', queued ? 'fix' : 'topic', head);
  await run('update-index', '--add', '--cacheinfo', '100644', blob, 'new');
  const both = await run('write-tree');
  const tip = await run(
    'commit-tree',
    both,
    '-p',
    queued ? reviewed : head,
    '-m',
    'restore new'
  );
  return { parentId, head, tip };
}

it('preserves independently reviewed deletions across fixOf links', async () => {
  for (const path of [
    'enrollment',
    'sweep',
    'report',
    'uncertain',
    'queued',
    'persisted',
    'queued report',
    'retry',
  ]) {
    await using t = await createTestServices();
    const repo = await patches(t);
    const { add, step, finish, reviewed, base, run, ctx, p, moved } = repo;
    const queued = ['queued', 'persisted', 'queued report', 'retry'].includes(
      path
    );
    const { parentId, head, tip } = await deletion(
      repo,
      queued,
      path === 'retry'
    );
    const report = path.endsWith('report');
    if (['enrollment', 'queued', 'report', 'queued report'].includes(path)) {
      await run('branch', '-f', 'main', tip);
    }
    const id = await add(
      head,
      queued ? 'fix' : 'topic',
      path === 'uncertain' ? base : reviewed,
      { parentId }
    );
    if (queued) {
      const lane = await readLane(ctx, p);
      assert.equal(lane.entries[0].supersededBy, id);
      if (path === 'persisted') {
        const saved = structuredClone(lane);
        saved.entries[1].reviewedBase = base;
        await saveLane(ctx, lane, saved);
      }
    }
    if (report || path === 'retry') {
      await step(id);
      const checkout = report ? tip : moved;
      await finish('INTEGRATED\nEQUIVALENCE: COMPLETE', {
        baseCommit: checkout,
        commit: checkout,
        committed: false,
        commits: 0,
      });
    }
    await run('branch', '-f', 'main', tip);
    let result = await step(id);
    if (path === 'retry') {
      t.clock.advance(5000);
      result = await step(id);
      const job = await t.services.jobs.get(String(result.integration));
      assert.equal(job.metadata.deterministic, false);
      assert.equal(job.metadata.reviewedBase, undefined);
    }
    assert.equal(result.state, report ? 'failed' : 'rebasing', path);
    assert.equal(
      result.reviewedBase,
      queued || path === 'uncertain' ? undefined : reviewed
    );
  }
});

it('prefers independent tree verification over integration reports', async () => {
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
    await run('branch', '-f', 'main', different);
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
    assert.equal(done.state, present ? 'landed-equivalent' : 'failed');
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
  const { add, step, finish, base } = await diverged(t);
  await add();
  for (let i = 0; i < 2; i++) {
    const active = await step();
    assert.equal(active.state, 'rebasing');
    const job = await t.services.jobs.get(String(active.integration));
    assert.equal(job.baseRef, base);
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
  assert.equal(failed.rebases, undefined);
});
it('retries a transient login failure silently', async () => {
  await using t = await createTestServices();
  const { add, step, finish, base } = await diverged(t);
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
it('sweeps a waiting ancestor', async () => {
  await using t = await createTestServices();
  const { add, step, run, head } = await setup(t);
  await add();
  await run('branch', '-f', 'main', head);
  const done = await step();
  assert.equal(done.state, 'landed-equivalent');
  assert.match(String(done.reason), /already/i);
  assert.ok(
    t.eventsOf('alert').some(e => e.data.resolves === 'review.autopilot')
  );
});
it('records an equivalent patch with another commit id at admission', async () => {
  await using t = await createTestServices();
  const { add, step, run, base } = await setup(t);
  const blob = await run('hash-object', '-w', '/dev/null');
  await run('read-tree', base);
  await run('update-index', '--add', '--cacheinfo', '100644', blob, 'new');
  const tree = await run('write-tree');
  const a = await run('commit-tree', tree, '-p', base, '-m', 'a');
  const b = await run('commit-tree', tree, '-p', base, '-m', 'b');
  await run('branch', '-f', 'main', a);
  await run('branch', '-f', 'topic', b);
  await add(b);
  const equivalent = await step();
  assert.equal(equivalent.state, 'landed-equivalent');
  assert.equal(equivalent.candidate, a);
});

it('raises one account incident after three attempts and clears it on removal', async () => {
  await using t = await createTestServices();
  const { ctx, add, step, finish, base, moved, run } = await diverged(t);
  const first = await add();
  await run('branch', 'other', moved);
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
  const { ctx, add, step, finish, base } = await diverged(t);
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
  const { ctx, add, step, finish, base } = await diverged(t);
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

it('rebuilds after repeated target advances without a time limit', async () => {
  await using t = await createTestServices();
  await t.services.settings.update('mergeQueue', { maxRetries: 6 });
  const { add, step, finish, base, original, run } = await diverged(t);
  await add();
  let tip = base;
  const tree = await run('rev-parse', `${base}^{tree}`);
  for (let i = 0; i < 5; i++) {
    const current = await step();
    assert.equal(current.base, tip);
    assert.match(String(current.history?.at(-1)), /No overlapping files/);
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
  const retry = await step();
  assert.equal(retry.state, 'rebasing');
  const job = await t.services.jobs.get(String(retry.integration));
  assert.equal(job.metadata.deterministic, true);
  assert.equal(job.metadata.reviewedBase, original);
  for (const boundary of [undefined, tip]) {
    job.metadata.reviewedBase = boundary;
    for (const method of ['squash', 'rebase', 'keep']) {
      assert.throws(
        () => validateIntegration(job, retry, 'source', method),
        /mismatched reviewed range/
      );
    }
  }
});

it('charges only external movement against the target retry limit', async () => {
  await using t = await createTestServices();
  await t.services.settings.update('mergeQueue', { maxRetries: 0 });
  const { add, step, run, moved } = await setup(t);
  await add();
  const candidate = await step();
  assert.equal(candidate.direct, true);
  await run('branch', '-f', 'main', moved);
  const failed = await step();
  assert.equal(failed.state, 'failed');
  assert.match(String(failed.reason), /outside the queue/);
});

it('links successive approved heads and retains just one live round', async () => {
  await using t = await createTestServices();
  const { add, step, run, moved, ctx } = await setup(t);
  const first = await add();
  await run('branch', 'fix', moved);
  const second = await add(moved, 'fix', undefined, { parentId: first });
  const old = await step(first);
  assert.equal(old.state, 'superseded');
  assert.equal(old.supersededBy, second);
  const next = await step(second);
  // A manual continuation has no provable range, so it is integrated.
  assert.equal(next.state, 'rebasing');
  await assert.rejects(
    control(ctx, { action: 'add', id: first }, 'owner', true),
    /Already queued|Superseded/
  );
});

it('retires stale approvals once with an audit record', async () => {
  await using t = await createTestServices();
  const { add, step } = await setup(t);
  await add();
  t.clock.advance(31 * 86400000);
  const old = await step();
  assert.equal(old.state, 'retired');
  await step();
  const audit = await t.services.audit.list({ action: 'merge.retired' });
  assert.equal(audit.length, 1);
});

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

it('retires a pending entry when the latest reviewer requests changes', async () => {
  await using t = await createTestServices();
  const { add, step, input, actor, finish, head } = await setup(t);
  const id = await add();
  await t.services.queue.enqueue(
    { ...input, parentId: id, kind: 'review', mode: 'ro' },
    actor
  );
  await finish('CHANGES REQUESTED\nBLOCKER: data loss', { baseCommit: head });
  const old = await step();
  assert.equal(old.state, 'retired');
  assert.equal(old.integration, undefined);
});

it('detects a two-commit change squashed onto main after integration failed', async () => {
  await using t = await createTestServices();
  const { add, step, run, base, reviewed, finish } = await patches(t);
  const blob = await run('hash-object', '-w', '/dev/null');
  await run('read-tree', reviewed);
  await run('update-index', '--add', '--cacheinfo', '100644', blob, 'second');
  const tree = await run('write-tree');
  const head = await run('commit-tree', tree, '-p', reviewed, '-m', 'second');
  const squash = await run('commit-tree', tree, '-p', base, '-m', 'both');
  await run('branch', '-f', 'topic', head);
  const external = await run(
    'commit-tree',
    tree,
    '-p',
    base,
    '-m',
    'external-empty',
    '-m',
    'other'
  );
  const empty = await run('rev-parse', `${base}^{tree}`);
  const tip = await run('commit-tree', empty, '-p', external, '-m', 'undo');
  await run('branch', '-f', 'main', tip);
  await add(head);
  await step();
  await finish('BLOCKER', { baseCommit: tip });
  const failed = await step();
  assert.equal(failed.state, 'failed');
  await run('branch', '-f', 'main', squash);
  const done = await step();
  assert.equal(done.state, 'landed-equivalent');
  assert.equal(done.observedBase, squash);
});

for (const depth of [1, 2]) {
  it(`rejects cyclic supersession at dependency depth ${depth}`, async () => {
    await using t = await createTestServices();
    const { add, run, ctx, p, base, moved, step } = await setup(t);
    const first = await add();
    let parent = first;
    const tree = await run('rev-parse', `${base}^{tree}`);
    for (let i = 0; i < depth; i++) {
      const branch = `dep${i}`;
      const head = await run('commit-tree', tree, '-p', base, '-m', branch);
      await run('branch', branch, head);
      parent = await add(head, branch, base, { depends: [parent] });
    }
    const before = await readLane(ctx, p);
    await run('branch', 'fix', moved);
    await assert.rejects(
      add(moved, 'fix', base, { parentId: first, depends: [parent] }),
      /dependency cycle/
    );
    const after = await readLane(ctx, p);
    assert.deepEqual(after, before);
    const original = before.entries.find(e => e.id === first);
    assert.ok(original);
    original.depends = [parent];
    await t.services.kv.set('merge.queue', before.key, before);
    const legacy = await step(first);
    assert.equal(legacy.state, 'failed');
    assert.match(String(legacy.reason), /dependency cycle/);
  });
}

for (const scenario of [
  'approved',
  'blocker',
  'owner override',
  'triage override',
  'wrong head',
  'wrong work',
  'wrong review',
  'wrong checkout',
]) {
  it(`upgrades queued convergence evidence: ${scenario}`, async () => {
    await using t = await createTestServices();
    const { ctx, p, head, input, actor, finish, step, base } = await setup(t);
    const { projects, queue, reviews, jobs } = t.services;
    await projects.update(p.id, {
      providerOverrides: {
        review: { enabled: true, convergence: 'converge' },
        land: { enabled: true, requireSignature: false },
      },
    });
    const work = await queue.enqueue({ ...input, branch: 'topic' }, actor);
    await finish('Done', {
      commit: head,
      baseCommit: base,
      pushed: true,
      mergeBranch: 'topic',
    });
    await reviews.tick();
    const report = JSON.stringify({
      version: 1,
      head,
      status: 'complete',
      inspected: {
        sha: head,
        files: ['file.txt'],
        checks: [{ command: 'git diff', result: 'clean' }],
      },
      findings: [],
    });
    await finish(['Checked', '```vespiary-review', report, '```'].join('\n'), {
      baseCommit: head,
      reviewFiles: ['file.txt'],
    });
    await reviews.tick();
    await control(ctx, { action: 'add', id: work.id }, 'owner', true);
    const review = await jobs.latestReview(work.id);
    assert.ok(review);
    const metadata = review.metadata;
    delete metadata.classifiedReview;
    metadata.verdict = 'review failed';
    metadata.reviewedSha = null;
    if (scenario === 'wrong checkout') {
      metadata.baseCommit = base;
    }
    await t.store.run('UPDATE jobs SET metadata=? WHERE id=?', [
      JSON.stringify(metadata),
      review.id,
    ]);
    const root = await t.store.get('SELECT review_data FROM jobs WHERE id=?', [
      work.id,
    ]);
    const data = JSON.parse(root?.review_data);
    const round = data.history.at(-1);
    if (scenario === 'blocker') {
      round.findings = [{ blocks: true }];
    }
    if (scenario.endsWith('override')) {
      round.verdict = 'CHANGES REQUESTED';
      round.blockers = ['Unresolved finding'];
      round.findings = [{ blocks: true }];
      if (scenario === 'owner override') {
        data.ownerDecision = 'ship';
      } else {
        data.triagedBy = 'triage';
      }
    }
    if (scenario === 'wrong head') {
      round.head = base;
    }
    if (scenario === 'wrong work') {
      round.workId = review.id;
    }
    if (scenario === 'wrong review') {
      round.reviewId = work.id;
    }
    await t.store.run('UPDATE jobs SET review_data=? WHERE id=?', [
      JSON.stringify(data),
      work.id,
    ]);
    await backfill(t.store);
    const entry = await step(work.id);
    assert.equal(entry.state, scenario === 'approved' ? 'checking' : 'retired');
  });
}

for (const driver of DRIVERS) {
  it(`fences competing landers and replaces a dead holder on ${driver}`, async context => {
    context.mock.timers.enable({ apis: ['setInterval'] });
    await using t = await createTestServices({ driver });
    const { ctx, p, add, step } = await setup(t);
    const key = leaseKey(p.source, 'main');
    const id = await add();
    const { kv } = t.services;
    await leased(ctx, key, async token => {
      const held = await kv.get('merge.leases', key);
      assert.equal(held.id, token);
      assert.equal(held.heartbeat, held.started);
      t.clock.advance(60000);
      context.mock.timers.tick(60000);
      const waiting = await step(id);
      const renewed = await kv.get('merge.leases', key);
      assert.equal(renewed.id, token);
      assert.equal(renewed.heartbeat, t.clock.now());
      assert.equal(renewed.until, held.until + 60000);
      assert.equal(waiting.state, 'waiting');
      assert.equal(waiting.rebases, undefined);
    });
    const released = await kv.get('merge.leases', key);
    assert.equal(released, undefined);
    await kv.set('merge.leases', key, { id: 'dead', until: t.clock.now() - 1 });
    const next = await step(id);
    assert.equal(next.state, 'checking');
    assert.equal(next.integration, undefined);
  });
  it(`discards speculative work after failed checks on ${driver}`, async () => {
    await using t = await createTestServices({ driver });
    await t.services.settings.update('mergeQueue', { checks: [['test']] });
    const { add, step, finish, base, head, moved, run } = await setup(t);
    await run('branch', 'other', moved);
    const first = await add();
    const second = await add(moved, 'other');
    const stacked = await step(second);
    assert.equal(stacked.stackedOn, first);
    const integration = await t.services.jobs.get(String(stacked.integration));
    assert.equal(integration.baseRef, head);
    await finish('', { baseCommit: base, mergeReport: ['ok'] });
    await finish('', {
      baseCommit: head,
      mergeReport: [`1-${'b'.repeat(64)}`],
    });
    await finish('BLOCKER: conflict with earlier candidate', {
      baseCommit: head,
    });
    const failed = await step(first);
    assert.equal(failed.state, 'failed');
    assert.match(String(failed.reason), /New failures/);
    const rebuilt = await step(second);
    assert.equal(rebuilt.base, base);
    assert.equal(rebuilt.candidate, moved);
    assert.equal(rebuilt.state, 'checking');
    assert.equal(rebuilt.rebases, undefined);
    assert.equal(rebuilt.checks?.length, 2);
  });
  it(`lands two stacked heads in order on ${driver}`, async () => {
    await using t = await createTestServices({ driver });
    await t.services.settings.update('mergeQueue', { maxRetries: 0 });
    const { ctx, add, step, base, head, run } = await setup(t);
    const tree = await run('rev-parse', `${head}^{tree}`);
    const child = await run('commit-tree', tree, '-p', head, '-m', 'child');
    await run('branch', 'child', child);
    const first = await add();
    const second = await add(child, 'child');
    const stacked = await step(second);
    assert.equal(stacked.base, head);
    assert.equal(stacked.candidate, child);
    assert.equal(stacked.stackedOn, first);
    await step();
    /** @param {string} id - Entry
     * @param {string} candidate - Tested head
     * @param {string} expected - Tested base */
    async function land(id, candidate, expected) {
      await control(
        ctx,
        { action: 'approve', id, candidate, expected },
        'operator',
        true
      );
      await step(id);
      const landed = await step(id);
      assert.equal(landed.state, 'landed', landed.reason);
    }
    await land(first, head, base);
    const ready = await step(second);
    assert.equal(ready.rebases, undefined);
    assert.equal(ready.integration, undefined);
    await land(second, child, head);
    const tip = await run('rev-parse', 'main');
    assert.equal(tip, child);
  });
}

it('limits preparation to the configured depth', async () => {
  await using t = await createTestServices();
  const { run, add, step, head, ctx, p } = await setup(t);
  const tree = await run('rev-parse', `${head}^{tree}`);
  const second = await run('commit-tree', tree, '-p', head, '-m', 'second');
  const third = await run('commit-tree', tree, '-p', second, '-m', 'third');
  await run('branch', 'second', second);
  await run('branch', 'third', third);
  await add();
  await add(second, 'second');
  const id = await add(third, 'third');
  const pending = await step(id);
  assert.equal(pending.state, 'waiting');
  const lane = await readLane(ctx, p);
  assert.deepEqual(
    lane.entries.map(e => e.candidate),
    [head, second, undefined]
  );
  await t.services.settings.update('mergeQueue', { preparationConcurrency: 3 });
  const prepared = await step(id);
  assert.equal(prepared.candidate, third);
  assert.equal(prepared.base, second);
});

it('never fast-forwards commits below the reviewed range', async () => {
  await using t = await createTestServices();
  const { add, step, run, head } = await setup(t);
  const tree = await run('rev-parse', `${head}^{tree}`);
  const next = await run('commit-tree', tree, '-p', head, '-m', 'reviewed');
  await run('branch', '-f', 'topic', next);
  await add(next, 'topic', head);
  const entry = await step();
  assert.equal(entry.direct, undefined);
  assert.equal(entry.state, 'rebasing', entry.reason);
});

for (const scenario of ['retry', 'disabled', 'exhausted']) {
  it(`verifies hunk workers and queue policy (${scenario})`, async () => {
    await using t = await createTestServices();
    const repo = await setup(t, {
      checks: [['npm', 'test']],
      repairModels: ['claude', 'codex'],
      maxRepairAttempts: scenario === 'exhausted' ? 1 : 2,
    });
    const { p, add, step, finish, head, run } = repo;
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
    assert.equal(worker.provider, 'claude');
    if (scenario === 'disabled') {
      await t.services.projects.update(p.id, {
        providerOverrides: { land: { enabled: true, conflicts: false } },
      });
      const next = await t.services.queue.lease({ nodeId: 'node' });
      assert.equal(next, null);
      return;
    }
    await finish('invalid', {});
    const next = await step();
    if (scenario === 'exhausted') {
      assert.equal(next.state, 'failed');
      assert.match(String(next.reason), /exhausted/);
      await step();
      const requests = await t.services.requests.listOpen();
      assert.deepEqual(
        requests.map(r => r.kind),
        ['approval']
      );
      assert.equal(next.fix, undefined);
      return;
    }
    assert.equal(next.repair?.attempts[1].target, 'codex', next.reason);
    await finish('["one two"]', {});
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
        equivalent: false,
      },
    });
    const reviewing = await step();
    assert.ok(reviewing.repair?.review, reviewing.reason);
    await finish('APPROVED', {});
    await step();
    const checking = await step();
    assert.equal(checking.state, 'checking', checking.reason);
    for (const baseCommit of [base, head]) {
      await finish('', { baseCommit, mergeReport: ['ok'] });
    }
    const verified = await step();
    assert.equal(verified.state, 'needs decision', verified.reason);
    assert.equal(verified.repair?.verified?.head, head);
  });
}

/** @param {Awaited<ReturnType<typeof setup>>} repo - Fixture
 * @param {string} parent - Starting commit
 * @param {string} file - Added path */
async function addFile({ run }, parent, file) {
  const blob = await run('hash-object', '-w', '/dev/null');
  await run('read-tree', parent);
  await run('update-index', '--add', '--cacheinfo', '100644', blob, file);
  const tree = await run('write-tree');
  const commit = await run('commit-tree', tree, '-p', parent, '-m', file);
  await run('branch', file, commit);
  return commit;
}

for (const target of ['unmoved', 'diverged']) {
  it(`never lands an unreviewed sibling below approved work (${target})`, async () => {
    await using t = await createTestServices();
    const repo = await setup(t);
    const { add, step, run, base, moved, input, actor, finish, ctx, p } = repo;
    const plan = await t.services.queue.enqueue(
      { ...input, mode: 'ro' },
      actor
    );
    await finish('Planned', { baseCommit: base });
    const links = { parentId: plan.id };
    const a = await addFile(repo, base, 'a');
    const b = await addFile(repo, base, 'b');
    const c = await addFile(repo, b, 'c');
    const first = await add(a, 'a', base, links);
    const id = await add(c, 'c', b, links);
    const lane = await readLane(ctx, p);
    assert.equal(lane.entries.find(e => e.id === first)?.supersededBy, id);
    const tip = target === 'unmoved' ? base : moved;
    await run('branch', '-f', 'main', tip);
    const entry = await step(id);
    assert.equal(entry.state, 'rebasing', entry.reason);
    assert.equal(entry.direct, undefined);
    assert.equal(entry.reviewedBase, b);
    const job = await t.services.jobs.get(String(entry.integration));
    assert.equal(job.metadata.replayChange, true);
    assert.equal(job.metadata.reviewedBase, b);
    const main = await run('rev-parse', 'main');
    assert.equal(main, tip);
  });
}

for (const mergeMethod of ['squash', 'rebase', 'keep', 'direct', 'agent']) {
  it(`refuses a candidate built before its range shrank (${mergeMethod})`, async () => {
    await using t = await createTestServices();
    const repo = await setup(t, {
      approvalMode: 'standing',
      conflicts: mergeMethod !== 'agent',
      mergeMethod: ['direct', 'agent'].includes(mergeMethod)
        ? 'rebase'
        : mergeMethod,
    });
    const { add, step, run, base, moved, input, actor, finish, ctx, p } = repo;
    await control(ctx, { action: 'grant', id: p.id }, 'operator', true);
    const a = await addFile(repo, base, 'a');
    const c = await addFile(repo, a, 'c');
    const parentId = await add(a, 'a');
    const direct = mergeMethod === 'direct';
    const tip = direct ? base : moved;
    await run('branch', '-f', 'main', tip);
    const id = await add(c, 'c', a, { parentId });
    const prepared = await step(id);
    assert.equal(prepared.reviewedBase, base, prepared.reason);
    assert.equal(Boolean(prepared.direct), direct);
    if (!direct) {
      const tree = await run('rev-parse', `${c}^{tree}`);
      const parents =
        mergeMethod === 'keep' ? ['-p', tip, '-p', c] : ['-p', tip];
      const commit = await run('commit-tree', tree, ...parents, '-m', 'work');
      await run('branch', 'candidate', commit);
      await finish('INTEGRATED', {
        baseCommit: tip,
        commit,
        committed: true,
        pushed: true,
        commits: 1,
        mergeBranch: 'candidate',
        ...(mergeMethod !== 'agent' && {
          replay: { equivalent: true, files: [], hunks: [], intent: '' },
        }),
      });
      const checking = await step(id);
      assert.equal(checking.state, 'checking', checking.reason);
    }
    await t.services.queue.enqueue(
      { ...input, parentId, kind: 'review', mode: 'ro' },
      actor
    );
    await finish('CHANGES REQUESTED\nBLOCKER: data loss', { baseCommit: a });
    const landing = await step(id);
    assert.equal(landing.state, 'landing', landing.reason);
    assert.equal(landing.reviewedBase, a);
    const refused = await step(id);
    assert.equal(refused.state, 'failed');
    if (!direct) {
      assert.match(String(refused.reason), /mismatched reviewed range/);
    }
    const main = await run('rev-parse', 'main');
    assert.equal(main, tip);
  });
}

it('refuses to keep parents that bring unreviewed commits', async () => {
  for (const target of ['base', 'moved']) {
    await using t = await createTestServices();
    const repo = await setup(t, { mergeMethod: 'keep' });
    const { add, step, run, base } = repo;
    const b = await addFile(repo, base, 'b');
    const c = await addFile(repo, b, 'c');
    const tip = target === 'base' ? base : repo.moved;
    await run('branch', '-f', 'main', tip);
    const id = await add(c, 'c', b);
    const entry = await step(id);
    assert.equal(entry.state, 'failed');
    assert.match(String(entry.reason), /outside the reviewed range/);
    assert.equal(entry.integration, undefined);

    const tree = await run('rev-parse', `${c}^{tree}`);
    const head = await run(
      'commit-tree',
      tree,
      '-p',
      tip,
      '-p',
      c,
      '-m',
      'merge'
    );
    await run('branch', 'merged', head);
    const cwd = join(t.paths.home, 'landing');
    await mkdir(cwd);
    const landing = fastForward(
      { cwd, env: { PATH: process.env.PATH ?? '', HOME: cwd } },
      {
        source: repo.source,
        base: 'main',
        branch: 'merged',
        head,
        expected: tip,
        method: 'keep',
        reviewed: c,
        reviewedBase: b,
        verify: false,
      },
      async () => {}
    );
    await assert.rejects(landing, /outside the reviewed range/);
    const main = await run('rev-parse', 'main');
    assert.equal(main, tip);
  }
});

it('does not extend a range over a predecessor whose approval was revoked', async () => {
  await using t = await createTestServices();
  const repo = await setup(t);
  const { add, step, base, input, actor, finish } = repo;
  const a = await addFile(repo, base, 'a');
  const c = await addFile(repo, a, 'c');
  const parentId = await add(a, 'a');
  await t.services.queue.enqueue(
    { ...input, parentId, kind: 'review', mode: 'ro' },
    actor
  );
  await finish('CHANGES REQUESTED\nBLOCKER: data loss', { baseCommit: a });
  const id = await add(c, 'c', a, { parentId });
  const entry = await step(id);
  assert.equal(entry.reviewedBase, a);
  assert.equal(entry.direct, undefined);
});

for (const scenario of ['verified range', 'old widened range']) {
  it(`survives an unreachable remote during the sweep (${scenario})`, async () => {
    await using t = await createTestServices();
    const repo = await setup(t);
    const { add, step, base, ctx, p, run } = repo;
    const bin = join(t.paths.home, 'bin');
    const outage = join(bin, 'outage');
    await mkdir(bin);
    await writeFile(
      join(bin, 'git'),
      `#!/bin/sh
if [ -e '${outage}' ] && [ "$1 $2" = 'ls-remote --heads' ]; then
  echo 'fatal: Could not resolve host' >&2
  exit 128
fi
PATH='${process.env.PATH}' exec git "$@"
`,
      { mode: 0o755 }
    );
    ctx.env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
    const a = await addFile(repo, base, 'a');
    const c = await addFile(repo, a, 'c');
    const parentId = await add(a, 'a');
    const id = await add(c, 'c', a, { parentId });
    await step(id);
    const ready = await step(id);
    assert.equal(ready.state, 'needs decision', ready.reason);
    assert.equal(ready.reviewedBase, base);
    await control(
      ctx,
      { action: 'approve', id, candidate: c, expected: base },
      'operator',
      true
    );
    const lane = await readLane(ctx, p);
    if (scenario !== 'verified range') {
      const saved = structuredClone(lane);
      delete saved.entries.find(e => e.id === id)?.range;
      await saveLane(ctx, lane, saved);
    }
    await writeFile(outage, '');
    let entry = await step(id);
    if (scenario !== 'verified range') {
      assert.equal(entry.state, 'waiting', entry.reason);
      assert.equal(entry.reviewedBase, undefined);
      assert.equal(entry.integration, undefined);
      await rm(outage);
      t.clock.advance(60000);
      entry = await step(id);
      assert.equal(entry.state, 'checking', entry.reason);
      assert.equal(entry.reviewedBase, base);
      return;
    }
    entry = await step(id);
    assert.equal(entry.state, 'landed', entry.reason);
    const main = await run('rev-parse', 'main');
    assert.equal(main, c);
  });
}

it('integrates reviewed commits without an accepted signature', async () => {
  await using t = await createTestServices();
  const { add, step, finish, run, base, ctx } = await setup(t, {
    requireSignature: true,
  });
  const { privateKey, publicKey } = await generateSshKey(keyTools(), 'test');
  await t.services.settings.update('executor', { signing: { publicKey } });
  const key = join(t.paths.home, 'signer');
  await writeFile(key, privateKey, { mode: 0o600 });
  const id = await add();
  const unsigned = await step(id);
  assert.equal(unsigned.state, 'rebasing', unsigned.reason);
  assert.equal(unsigned.direct, undefined);
  await finish('BLOCKER', { baseCommit: base });
  await control(ctx, { action: 'remove', id }, 'owner', true);
  const tree = await run('rev-parse', `${base}^{tree}`);
  const head = await run(
    '-c',
    'gpg.format=ssh',
    '-c',
    `user.signingkey=${key}`,
    'commit-tree',
    '-S',
    tree,
    '-p',
    base,
    '-m',
    'signed'
  );
  await run('branch', 'signed', head);
  const other = await add(head, 'signed');
  const signed = await step(other);
  assert.equal(signed.direct, true, signed.reason);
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
  const policy = /** @type {import('../repair-policy.mjs').Policy} */ ({
    approvalMode: 'standing',
    autoLandAfterRepair: true,
  });
  const strict = { ...policy, autoLandAfterRepair: false };
  /** @param {boolean} equivalent - Patch comparison
   * @param {string} [approved] - Commit seen by the reviewer */
  const repaired = (equivalent, approved) => ({
    ...entry,
    repair: {
      policy: '',
      models: [],
      stage: 'verified',
      attempts: [],
      report: { files: [], intent: '', hunks: [], equivalent },
      approved,
    },
  });
  assert.equal(allowGrant(policy, repaired(false)), false);
  assert.equal(allowGrant(policy, repaired(false, 'old')), false);
  assert.equal(allowGrant(policy, repaired(false, 'new')), true);
  assert.equal(allowGrant(policy, repaired(true)), true);
  assert.equal(allowGrant(strict, repaired(true)), false);
  assert.equal(allowGrant(strict, entry), true);
});

for (const autoLandAfterRepair of [true, false]) {
  it(`applies standing grants to agent integrations (${autoLandAfterRepair})`, async () => {
    await using t = await createTestServices();
    const { ctx, p, add, step, finish, head, base } = await setup(t, {
      approvalMode: 'standing',
      autoLandAfterRepair,
    });
    await control(ctx, { action: 'grant', id: p.id }, 'operator', true);
    const id = await add(head, 'topic', null);
    const active = await step(id);
    const job = await t.services.jobs.get(String(active.integration));
    assert.equal(job.metadata.deterministic, false);
    await finish('INTEGRATED', {
      baseCommit: base,
      commit: head,
      committed: true,
      pushed: true,
      commits: 1,
      mergeBranch: 'topic',
    });
    await step(id);
    const entry = await step(id);
    assert.equal(
      entry.state,
      autoLandAfterRepair ? 'landing' : 'needs decision',
      entry.reason
    );
  });
}

it('keeps an entry behind other work after repeated target moves', async () => {
  await using t = await createTestServices();
  const { ctx, p, add, step, finish, base, moved, run } = await diverged(t);
  await t.services.settings.update('mergeQueue', { preparationConcurrency: 1 });
  const first = await add();
  await control(
    ctx,
    { action: 'priority', id: first, priority: 5 },
    'owner',
    true
  );
  await run('branch', 'other', moved);
  const second = await add(moved, 'other');
  const tree = await run('rev-parse', `${base}^{tree}`);
  let tip = base;
  for (const name of ['one', 'two']) {
    await step(first);
    const next = await run('commit-tree', tree, '-p', tip, '-m', name);
    await run('branch', '-f', 'main', next);
    await finish('INTEGRATED', { baseCommit: tip });
    const waiting = await step(first);
    assert.equal(waiting.state, 'waiting', waiting.reason);
    t.clock.advance(name === 'one' ? 5000 : 0);
    tip = next;
  }
  const head = await run('commit-tree', tree, '-p', base, '-m', 'third');
  await run('branch', 'third', head);
  const third = await add(head, 'third');
  const lane = await readLane(ctx, p);
  assert.deepEqual(
    lane.entries.map(e => e.id),
    [second, first, third]
  );
  const active = await step(second);
  assert.equal(active.state, 'rebasing');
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
});
