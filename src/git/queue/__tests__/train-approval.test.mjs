import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { backfill } from '#store/migrations/063_merge_queue.mjs';
import { createTestServices } from '#test/services.mjs';

import { control } from '../control.mjs';
import { discover } from '../enrollment.mjs';
import { fastForward } from '../fast-forward.mjs';
import { readLane, saveLane } from '../state.mjs';
import { addFile, patches, setup } from './train-fixture.mjs';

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
    /**
     * @param {string} start - Include only this parent's files plus extra.
     * @returns {Promise<string>}
     */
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
    if (path === 'unknown') {
      assert.equal(entry.state, 'failed');
      assert.match(String(entry.reason), /Cannot establish the reviewed/);
      assert.equal(entry.reviewedBase, undefined);
      assert.equal(entry.integration, undefined);
      continue;
    }
    assert.equal(entry.state, path === 'report' ? 'failed' : 'rebasing', path);
    const job = await t.services.jobs.get(String(entry.integration));
    assert.equal(job.metadata.reviewedBase, base);
    assert.equal(job.metadata.deterministic, true);
  }
});

/** @param {Awaited<ReturnType<typeof patches>>} repo - Reviewed parent
 * @param {boolean} queued - Parent already admitted
 * @returns {Promise<{ parentId: string; head: string; tip: string; }>}
 */
async function deletion(repo, queued) {
  const { add, reviewed, base, run, input, actor, finish } = repo;
  let parentId;
  if (queued) {
    parentId = await add(reviewed);
  } else {
    const parent = await repo.ctx.services.queue.enqueue(input, actor);
    await finish('Done', {
      commit: reviewed,
      mergeBranch: 'parent',
      baseCommit: base,
    });
    parentId = parent.id;
  }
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
  ]) {
    await using t = await createTestServices();
    const repo = await patches(t);
    const { add, step, finish, reviewed, base, run, ctx, p } = repo;
    const queued = ['queued', 'persisted'].includes(path);
    const { parentId, head, tip } = await deletion(repo, queued);
    const report = path === 'report';
    if (['enrollment', 'queued', 'report'].includes(path)) {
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
    if (report) {
      await step(id);
      await finish('INTEGRATED\nEQUIVALENCE: COMPLETE', {
        baseCommit: tip,
        commit: tip,
        committed: false,
        commits: 0,
      });
    }
    await run('branch', '-f', 'main', tip);
    const result = await step(id);
    assert.equal(result.state, report || queued ? 'failed' : 'rebasing', path);
    if (queued) {
      // The two reviews touch the same path, so no single diff covers both.
      assert.equal(result.reviewedBase, undefined);
      assert.match(String(result.reason), /Cannot establish the reviewed/);
      assert.equal(result.integration, undefined);
    } else {
      assert.equal(result.reviewedBase, path === 'uncertain' ? base : reviewed);
    }
  }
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
  // Its own review started at the target, so the range needs no other proof.
  assert.equal(next.state, 'rebasing', next.reason);
  assert.equal(next.direct, undefined);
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
    const work = await queue.enqueue(input, actor);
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
    await control(ctx, { action: 'grant', id: p.id }, 'person:operator', true);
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
    const pending = await step(id);
    assert.equal(pending.state, 'needs decision', pending.reason);
    assert.ok(pending.decisionRef);
    await control(
      ctx,
      {
        action: 'approve',
        id,
        candidate: pending.candidate,
        expected: pending.base,
      },
      'person:operator',
      true
    );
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
    const fix = await t.services.jobs.get(String(entry.fix));
    assert.equal(fix.baseRef, 'main');
    assert.equal(fix.metadata.mergeFix, id);
    assert.ok(fix.prompt.includes(`${b}..${c}`));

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

for (const mergeMethod of ['squash', 'rebase', 'keep']) {
  it(`lands a fix of rejected work as one commit (${mergeMethod})`, async () => {
    await using t = await createTestServices();
    const repo = await setup(t, { mergeMethod });
    const { add, step, run, finish, base, input, actor } = repo;
    const rejected = await addFile(repo, base, 'secret');
    const work = await t.services.queue.enqueue(input, actor);
    await finish('Done', {
      commit: rejected,
      mergeBranch: 'secret',
      baseCommit: base,
      pushed: true,
    });
    const tree = await run('rev-parse', `${base}^{tree}`);
    const drop = await run('commit-tree', tree, '-p', rejected, '-m', 'drop');
    const fixed = await addFile(repo, drop, 'fixed');
    // The reviewer compares against the target, where the file never appears.
    const id = await add(fixed, 'fixed', base, { parentId: work.id });
    const entry = await step(id);
    assert.equal(entry.direct, undefined);
    assert.equal(entry.state, 'rebasing', entry.reason);
    const job = await t.services.jobs.get(String(entry.integration));
    assert.equal(job.metadata.mergeMethod, 'squash');
    await run('branch', '-f', 'fixed', fixed);
    const squashed = await addFile(repo, base, 'candidate');
    await finish('INTEGRATED', {
      baseCommit: base,
      commit: squashed,
      committed: true,
      pushed: true,
      commits: 1,
      mergeBranch: 'candidate',
      replay: { equivalent: true, files: [], hunks: [], intent: '' },
    });
    const checking = await step(id);
    assert.equal(checking.state, 'checking', checking.reason);
  });
}

it('does not extend a range over a predecessor whose approval expired', async () => {
  await using t = await createTestServices();
  const repo = await setup(t);
  const { add, step, base } = repo;
  const a = await addFile(repo, base, 'a');
  const c = await addFile(repo, a, 'c');
  const parentId = await add(a, 'a');
  t.clock.advance(31 * 86400000);
  const expired = await step(parentId);
  assert.equal(expired.state, 'retired');
  const id = await add(c, 'c', a, { parentId });
  const entry = await step(id);
  assert.equal(entry.reviewedBase, a);
  assert.equal(entry.direct, undefined);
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

for (const mergeMethod of /** @type {const} */ (['squash', 'rebase', 'keep'])) {
  for (const conflicts of [true, false]) {
    const name = `${mergeMethod}, conflicts ${conflicts}`;
    it(`refuses work whose reviewed range is unknown (${name})`, async () => {
      for (const work of ['single', 'replacement', 'follower']) {
        await using t = await createTestServices();
        const repo = await setup(t, { mergeMethod, conflicts });
        const { add, step, run, base, moved, ctx, p } = repo;
        const prerequisite = await addFile(repo, base, 'prerequisite');
        const a = await addFile(repo, prerequisite, 'a');
        /** @type {string|undefined} */
        let parentId;
        /** @type {string} */
        let id;
        if (work === 'replacement') {
          // Both reviews touch the same path.
          const tree = await run('rev-parse', `${prerequisite}^{tree}`);
          const head = await run('commit-tree', tree, '-p', a, '-m', 'undo a');
          await run('branch', 'fix', head);
          parentId = await add(a, 'a', prerequisite);
          id = await add(head, 'fix', a, { parentId });
        } else {
          if (work === 'follower') {
            await add();
          }
          id = await add(a, 'a', null);
        }
        if (work !== 'follower') {
          await run('branch', '-f', 'main', moved);
        }
        const tip = await run('rev-parse', 'main');
        const entry = await step(id);
        assert.equal(entry.integration, undefined);
        assert.equal(entry.candidate, undefined);
        if (work === 'follower') {
          assert.equal(entry.state, 'waiting');
          assert.equal(entry.deferred, repo.head);
          const lane = await readLane(ctx, p);
          const [front] = lane.entries;
          await control(ctx, { action: 'remove', id: front.id }, 'owner', true);
        }
        const refused = await step(id);
        assert.equal(refused.state, 'failed', work);
        assert.match(String(refused.reason), /Cannot establish the reviewed/);
        const main = await run('rev-parse', 'main');
        assert.equal(main, tip);
      }
    });
  }
}

it('rebuilds only the reviewed range on the current target once', async () => {
  await using t = await createTestServices();
  const repo = await setup(t, { mergeMethod: 'keep' });
  const { p, add, step, run, base } = repo;
  const b = await addFile(repo, base, 'b');
  const c = await addFile(repo, b, 'c');
  await run('branch', '-f', 'main', base);
  const id = await add(c, 'c', b);
  const { projects, queue } = t.services;
  const updated = await projects.update(p.id, {
    providerOverrides: {
      ...p.providerOverrides,
      review: { enabled: true, convergence: 'strict' },
    },
  });
  Object.assign(p, updated);
  const failed = await step(id);
  assert.equal(failed.state, 'failed');
  const repairing = await step(id);
  await step(id);
  const jobs = await queue.list();
  assert.equal(jobs.length, 1, repairing.reason);
  const [fix] = jobs;
  assert.equal(fix.id, repairing.fix);
  assert.equal(fix.baseRef, 'main');
  assert.equal(fix.metadata.fixCommit, undefined);
  assert.equal(fix.metadata.fixBranch, undefined);
  assert.equal(fix.metadata.mergeFix, id);
  assert.equal(fix.branch, null);
  assert.equal(fix.metadata.rebuildBase, b);
  assert.equal(fix.metadata.rebuildHead, c);
  assert.ok(fix.prompt.includes(`${b}..${c}`));
  const result = await addFile(repo, base, 'rebuilt');
  const branch = `vespiary/${fix.id}`;
  await run('branch', '-f', branch, result);
  await repo.finish('rebuilt', {
    commit: result,
    baseCommit: base,
    pushed: true,
    mergeBranch: branch,
  });
  await t.services.reviews.tick();
  const [review] = await queue.list();
  assert.equal(review.metadata.reviewCommit, result);
  await repo.finish(`VERDICT: APPROVED ${result}`, { baseCommit: result });
  await t.services.reviews.tick();
  await discover(repo.ctx);
  const lane = await readLane(repo.ctx, p);
  assert.equal(lane.entries.find(e => e.id === id)?.supersededBy, fix.id);
});

it('recovers a stored lockfile failure and raises one alert when its rebuild fails', async () => {
  await using t = await createTestServices();
  const { p, add, step, ctx } = await setup(t);
  const id = await add();
  const updated = await t.services.projects.update(p.id, {
    providerOverrides: { ...p.providerOverrides, review: { enabled: true } },
  });
  Object.assign(p, updated);
  const old = await readLane(ctx, p);
  const lane = structuredClone(old);
  const reason =
    'setup command failed (1): No entry for pkg@1 in pnpm-lock.yaml';
  Object.assign(lane.entries[0], { state: 'failed', reason });
  await saveLane(ctx, old, lane);
  t.clock.advance(80 * 3600000);
  const repairing = await step(id);
  const fix = await t.services.queue.lease({ nodeId: 'node' });
  assert.ok(fix, repairing.reason);
  assert.ok(fix.prompt.includes(reason));
  await t.services.queue.fail(fix.id, fix.leaseToken, {
    retryable: false,
    error: 'could not fix lock',
  });
  await step(id);
  await step(id);
  const alerts = await t.services.eventsLog.recent({ alerts: 'open' });
  const failures = alerts.filter(event => event.data.kind === 'merge.failure');
  assert.equal(failures.length, 1);
  assert.match(
    String(failures[0].data.text),
    /pkg@1.*rebuild failed.*could not fix lock.*Submit a corrected change/
  );
});

for (const setting of ['disabled', 'paused', 'autoFix off']) {
  it(`uses queueFixOnFailure when rebuild review is ${setting}`, async () => {
    await using t = await createTestServices();
    const repo = await setup(t, {
      mergeMethod: 'keep',
      queueFixOnFailure: true,
    });
    const { p, add, step, run, base } = repo;
    const b = await addFile(repo, base, 'b');
    const c = await addFile(repo, b, 'c');
    await run('branch', '-f', 'main', base);
    const id = await add(c, 'c', b);
    const review = {
      enabled: setting !== 'disabled',
      autoFix: setting !== 'autoFix off',
      convergence: 'strict',
    };
    if (setting === 'paused') {
      await t.services.settings.update('swarm', { review: { paused: true } });
    }
    const current = await t.services.projects.update(p.id, {
      providerOverrides: { ...p.providerOverrides, review },
    });
    Object.assign(p, current);
    const failed = await step(id);
    assert.equal(failed.state, 'failed');
    const [fix] = await t.services.queue.list();
    assert.equal(fix.metadata.mergeFix, id);
    assert.equal(fix.metadata.rebuild, undefined);
    assert.equal(fix.metadata.fixCommit, c);
  });
}
