import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { git } from '#executor/git.mjs';
import { createTestServices } from '#test/services.mjs';

import { fastForward } from '../fast-forward.mjs';
import { approver } from '../land.mjs';
import { control, nextEntry, readLane } from '../merge.mjs';
import { regressions, tick } from '../processor.mjs';
/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Lane} from '../merge.mjs' */

it('orders eligible work, skips failed dependencies and gates standing approvals', () => {
  const first = {
    id: 'a',
    priority: 0,
    review: 'r',
    head: 'head',
    reviewedAt: 10,
    depends: [],
    state: 'waiting',
  };
  const dependent = { ...first, id: 'b', priority: 3, depends: ['a'] };
  /** @type {Lane} */
  const lane = {
    project: 'p',
    key: 'k',
    name: 'project',
    base: 'main',
    paused: false,
    entries: [dependent, first, { ...first, id: 'c' }],
  };
  assert.equal(nextEntry(lane), first);
  first.state = 'failed';
  assert.equal(nextEntry(lane)?.id, 'c');
  first.state = 'landed';
  assert.equal(nextEntry(lane), dependent);
  lane.paused = true;
  assert.equal(nextEntry(lane), undefined);
  lane.grant = { actor: 'owner', since: 9, until: 20 };
  assert.equal(approver(lane, dependent, 19), 'owner');
  assert.equal(approver(lane, dependent, 20), undefined);
  delete lane.grant;
  assert.equal(approver(lane, dependent, 15), undefined);
});
it('accepts fixed or identical baseline failures and blocks new failures', () => {
  assert.deepEqual(
    regressions(['1-a', '1-b', 'ok', '1-d'], ['ok', '1-b', '1-c', '1-e']),
    [3, 4]
  );
});

/** @param {string} home - Scratch directory */
async function repository(home) {
  const cwd = join(home, 'remote.git');
  await mkdir(cwd);
  /** @param {string[]} args - Git arguments */
  const run = async (...args) => {
    const out = await git(args, {
      cwd,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: home,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 't@example.org',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 't@example.org',
      },
    });
    return out.trim();
  };
  await run('init', '--bare', '-b', 'main');
  const tree = await run('hash-object', '-t', 'tree', '-w', '/dev/null');
  const base = await run('commit-tree', tree, '-m', 'base');
  const head = await run('commit-tree', tree, '-p', base, '-m', 'integration');
  const moved = await run('commit-tree', tree, '-p', base, '-m', 'other');
  await run('push', cwd, `${base}:refs/heads/main`, `${head}:refs/heads/topic`);
  return { source: `file://${cwd}`, run, head, base, moved };
}
for (const move of [true, false]) {
  it(`gates a real fast-forward and ${move ? 'requeues a moved base' : 'lands a verified parent'}`, async () => {
    await using t = await createTestServices();
    const ctx = /** @type {ModuleContext} */ (
      /** @type {unknown} */ ({
        ...t,
        isLeader: () => true,
        verifyLeader: async () => true,
        log: console,
      })
    );
    const { source, run, head, base, moved } = await repository(t.paths.home);
    const { projects, queue } = t.services;
    const p = await projects.create({
      name: 'demo',
      sourceKind: 'git',
      source,
      defaultBranch: 'main',
      pushBranches: true,
      providerOverrides: {
        land: { requireSignature: false, checks: [['npm', 'test']] },
      },
    });
    const mergeSource = createHash('sha256').update(source).digest('hex');
    const input = { project: p.id, title: 'work', prompt: 'test' };
    const job = await queue.enqueue(input, { by: 'test' });
    const id = job.id;
    /** @param {string} resultSummary - Outcome
     * @param {object} metadata - Executor evidence */
    async function finish(resultSummary, metadata) {
      const leased = await queue.lease({ nodeId: 'node' });
      assert.ok(leased);
      await queue.complete(leased.id, leased.leaseToken, {
        resultSummary,
        metadata: { mergeSource, ...metadata },
      });
    }
    await finish('Done', { commit: head, pushed: true });
    const review = await queue.enqueue(
      { ...input, parentId: id, kind: 'review', mode: 'ro' },
      { by: 'test' }
    );
    assert.equal(review.baseRef, head);
    await finish('APPROVED', { baseCommit: head });
    await tick(ctx);
    const lane = await readLane(ctx, p);
    assert.equal(lane.entries[0]?.state, 'rebasing', lane.entries[0]?.reason);
    await finish('INTEGRATED', {
      baseCommit: base,
      committed: true,
      pushed: true,
      commits: 1,
      mergeBranch: 'topic',
      commit: head,
    });
    await tick(ctx);
    await finish('', {
      baseCommit: base,
      mergeReport: [`1-${'a'.repeat(64)}`],
    });
    await finish('', {
      baseCommit: head,
      mergeReport: [`1-${'a'.repeat(64)}`],
    });
    await tick(ctx);
    const pending = await readLane(ctx, p);
    assert.equal(pending.entries[0].state, 'needs decision');
    const approve = {
      action: /** @type {const} */ ('approve'),
      id,
      candidate: head,
    };
    await assert.rejects(control(ctx, approve, 'agent', false));
    await assert.rejects(
      control(ctx, { ...approve, candidate: base }, 'owner', true)
    );
    await control(ctx, approve, 'owner', true);
    await tick(ctx);
    if (move) {
      await run('push', source, `${moved}:refs/heads/main`);
    }
    await tick(ctx);
    const final = await readLane(ctx, p);
    assert.equal(
      final.entries[0].state,
      move ? 'waiting' : 'landed',
      final.entries[0].reason
    );
    const sha = await run('rev-parse', 'main');
    assert.equal(sha, move ? moved : head);
  });
}

it('rejects unsigned candidates and fences a concurrent update at push time', async () => {
  await using t = await createTestServices();
  const { source, base, head, moved, run } = await repository(t.paths.home);
  const target = {
    source,
    base: 'main',
    branch: 'topic',
    expected: base,
    head,
    verify: true,
  };
  const options = {
    cwd: join(t.paths.home, 'verify'),
    env: { PATH: process.env.PATH ?? '', HOME: t.paths.home },
  };
  await mkdir(options.cwd);
  await assert.rejects(
    fastForward(options, target, async () => {}),
    /Unsigned/
  );
  options.cwd = join(t.paths.home, 'race');
  await mkdir(options.cwd);
  await assert.rejects(
    fastForward(options, { ...target, verify: false }, async () => {
      await run('push', source, `${moved}:refs/heads/main`);
    })
  );
  const sha = await run('rev-parse', 'main');
  assert.equal(sha, moved);
});

it('rejects forged review data, applies a manual queue policy and picks the last fix', async () => {
  await using t = await createTestServices();
  const ctx = /** @type {ModuleContext} */ (
    /** @type {unknown} */ ({ ...t, isLeader: () => true, log: console })
  );
  const { projects, queue } = t.services;
  const source = 'https://example.org/repo.git';
  const p = await projects.create({
    name: 'demo',
    sourceKind: 'git',
    source,
    defaultBranch: 'main',
    pushBranches: true,
    providerOverrides: { land: {} },
  });
  const input = { project: p.id, title: 'work', prompt: 'edit' };
  const mergeSource = createHash('sha256').update(source).digest('hex');
  const commit = 'a'.repeat(40);
  /** @param {string} resultSummary - Verdict
   * @param {object} metadata - Executor records */
  async function finish(resultSummary, metadata) {
    const leased = await queue.lease({ nodeId: 'node' });
    assert.ok(leased);
    await queue.complete(leased.id, leased.leaseToken, {
      resultSummary,
      metadata: { mergeSource, ...metadata },
    });
  }
  await control(ctx, { action: 'manual', id: p.id }, 'owner', true);
  const root = await queue.enqueue(
    { ...input, branch: 'work', metadata: { commit, pushed: true } },
    { by: 'test' }
  );
  await finish('Done', {});
  await assert.rejects(
    control(ctx, { action: 'add', id: root.id }, 'agent', false),
    /pushed/
  );
  const fix = await queue.enqueue(
    { ...input, branch: 'work-r1' },
    { by: 'test' }
  );
  await finish('Done', { commit, pushed: true });
  const review = {
    ...input,
    parentId: fix.id,
    kind: /** @type {const} */ ('review'),
  };
  await queue.enqueue(review, { by: 'test' });
  await finish('APPROVED\nBLOCKER wrong', { baseCommit: commit });
  await assert.rejects(
    control(ctx, { action: 'add', id: root.id }, 'agent', false),
    /review/
  );
  await queue.enqueue(review, { by: 'test' });
  await finish('APPROVED', { baseCommit: commit });
  await tick(ctx);
  const empty = await readLane(ctx, p);
  assert.equal(empty.entries.length, 0);
  await control(ctx, { action: 'add', id: root.id }, 'agent', false);
  const lane = await readLane(ctx, p);
  assert.equal(lane.entries[0].id, fix.id);
});
