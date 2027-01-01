import assert from 'node:assert/strict';
import { join } from 'node:path';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

import { control } from '../control.mjs';
import { processProject } from '../processor.mjs';
import { assertCandidate } from '../reviewed-range.mjs';
import { currentApproval, readLane, saveLane } from '../state.mjs';
import { lab } from './queue-lab.mjs';

const methods = /** @type {const} */ (['squash', 'rebase', 'keep']);
const checks = [['npm', 'test']];
const repairs = {
  checks,
  repairModels: ['claude:sonnet', 'codex', 'claude:haiku'],
  maxRepairAttempts: 2,
};

/** Work whose two commits both conflict with the target.
 * @param {Awaited<ReturnType<typeof lab>>} repo - Checkout
 * @returns {Promise<{ id: string; head: string; }>}
 */
async function conflicting({ commit, work, publish, submit, review }) {
  const start = await commit('start', { file: 'top\nmid\nend\n' });
  await publish('HEAD');
  await commit('first', { file: 'top\ntry\nend\n' });
  await commit('second', { file: 'top\nmid\nend\n', other: 'approved\n' });
  const item = await submit(start);
  await review(item);
  await work('switch', '-qC', 'target', start);
  await commit('target', { file: 'top\ntarget\nend\n' });
  await publish('HEAD');
  return item;
}

for (const verdict of ['BLOCKER', 'APPROVED']) {
  it(`reviews what a rebase repair leaves in the history (${verdict})`, async () => {
    await using t = await createTestServices();
    const repo = await lab(t, { ...repairs, mergeMethod: 'rebase' });
    const { id } = await conflicting(repo);
    const before = await repo.run('rev-parse', 'main');
    // The second commit removes the line again, so the net change is approved.
    const first = 'target\nunapproved\n';
    const { entry, reviews } = await repo.drain(id, {
      verdict,
      answers: [[first], ['target\n'], [first], ['target\n']],
    });
    assert.ok(reviews > 0, `landed without a review: ${entry.reason}`);
    if (verdict === 'APPROVED') {
      assert.equal(entry.state, 'landed', entry.reason);
      return;
    }
    assert.equal(entry.state, 'failed');
    const after = await repo.run('rev-parse', 'main');
    assert.equal(after, before);
  });
}

for (const mergeMethod of methods) {
  it(`never lands a line of an unlanded parent through a repair (${mergeMethod})`, async () => {
    await using t = await createTestServices();
    const repo = await lab(t, { ...repairs, mergeMethod });
    const { commit, work, publish, submit, review, drain, history } = repo;
    const start = await commit('start', { file: 'top\nend\n' });
    await publish('HEAD');
    const parent = await commit('parent', { file: 'top\nunapproved\nend\n' });
    await commit('approved', { file: 'top\nwanted\nunapproved\nend\n' });
    const item = await submit(parent);
    await review(item);
    await work('switch', '-qC', 'target', start);
    await commit('target', { file: 'top\ntarget\nend\n' });
    await publish('HEAD');
    // Nobody approved the parent, so a person has to allow what lands alone.
    const { entry, asked } = await drain(item.id, {
      approve: true,
      verdict: 'APPROVED',
      answers: [['target\nwanted\nunapproved\n'], ['target\nwanted\n']],
    });
    if (mergeMethod === 'keep') {
      assert.equal(entry.state, 'failed');
      assert.match(String(entry.reason), /outside the reviewed range/);
    } else {
      assert.match(String(asked), /no approved work reaches/);
      assert.equal(entry.state, 'landed', entry.reason);
      assert.equal(entry.repair?.attempts.length, 2);
      const text = await repo.run('show', 'main:file');
      assert.equal(text, 'top\ntarget\nwanted\nend');
    }
    const log = await history();
    assert.doesNotMatch(log, /unapproved/);
  });
}

for (const mergeMethod of methods) {
  for (const series of ['separate review', 'review loop']) {
    for (const target of ['unmoved', 'moved']) {
      it(`keeps rejected commits out of the history (${mergeMethod}, ${series}, ${target} target)`, async () => {
        await using t = await createTestServices();
        const repo = await lab(t, { mergeMethod });
        const { commit, work, publish, submit, review, drain, history } = repo;
        const start = await commit('start', { file: 'one\n' });
        await publish('HEAD');
        await commit('rejected', { file: 'one\n', secret: 'hunter2\n' });
        const rejected = await submit(start);
        await review(rejected, 'CHANGES REQUESTED');
        await work('rm', '-q', 'secret');
        await commit('fixed', { wanted: 'wanted\n' });
        const fix = await submit(start, rejected.id);
        if (series === 'review loop') {
          await t.store.run('UPDATE jobs SET review_root=? WHERE id=?', [
            rejected.id,
            fix.id,
          ]);
        }
        await review(fix);
        if (target === 'moved') {
          await work('switch', '-qC', 'target', start);
          await commit('target', { target: 'target\n' });
          await publish('HEAD');
        }
        const { entry } = await drain(fix.id);
        assert.equal(entry.state, 'landed', entry.reason);
        const wanted = await repo.run('show', 'main:wanted');
        assert.equal(wanted, 'wanted');
        const log = await history();
        assert.doesNotMatch(log, /hunter2|rejected/);
      });
    }
  }
}

for (const mergeMethod of ['squash', 'keep']) {
  for (const conflicts of [true, false]) {
    for (const removed of /** @type {const} */ ([
      'text',
      'binary',
      'repeated',
    ])) {
      // Only a file that the work edited itself needs another review.
      const again = removed === 'repeated';
      it(`keeps a revert on the target ${again ? 'after another' : 'without another'} review (${mergeMethod}, conflicts ${conflicts}, ${removed})`, async () => {
        await using t = await createTestServices();
        const repo = await lab(t, { mergeMethod, conflicts, checks });
        const { commit, work, publish, submit, review, drain } = repo;
        const noise = Array.from({ length: 400 }, (_, i) => `${i * i}`);
        const old = `${noise.join('\0')}\0`;
        const body = `${noise.join('\n')}\n`;
        const start = await commit('start', { file: body, data: old });
        await commit(
          'other author',
          {
            text: { other: 'other\n' },
            binary: { data: `${old}new\0` },
            repeated: { file: `same\n${body}` },
          }[removed]
        );
        await work('branch', 'upstream');
        await publish('upstream');
        await work('switch', '-qC', 'topic', start);
        // Another copy of a line hides the restored one from a line comparison.
        await commit('approved', { file: `${body}same\n` });
        await work('merge', '-q', '--no-edit', 'upstream');
        const item = await submit(start);
        await review(item);
        await work('switch', '-q', 'upstream');
        await work('revert', '--no-edit', 'HEAD');
        await publish('HEAD');
        const { entry, reviews } = await drain(item.id, {
          verdict: again ? 'APPROVED' : 'BLOCKER',
        });
        assert.equal(reviews, Number(again && conflicts));
        if (again && !conflicts) {
          assert.equal(entry.state, 'failed');
          assert.match(String(entry.reason), /differs from the/);
          return;
        }
        assert.equal(entry.state, 'landed', entry.reason);
        const diff = await repo.run('diff', '--name-only', start, 'main');
        assert.equal(diff, 'file');
        const file = await repo.run('show', 'main:file');
        assert.equal(`${file}\n`, `${body}same\n`);
      });
    }
  }
}

it('lands merged work after the target changed the same file again', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, {});
  const { commit, work, publish, submit, review, drain } = repo;
  const lines = Array.from({ length: 30 }, (_, i) => `line ${i}`);
  /**
   * @param {Record<number,string>} edits - Replaced lines
   * @returns {string}
   */
  const text = edits => `${lines.map((s, i) => edits[i] ?? s).join('\n')}\n`;
  const start = await commit('start', { file: text({}) });
  await commit('other', { file: text({ 2: 'other' }) });
  await work('branch', 'upstream');
  await publish('upstream');
  await work('switch', '-qC', 'topic', start);
  await commit('approved', { file: text({ 25: 'wanted' }) });
  await work('merge', '-q', '--no-edit', 'upstream');
  const item = await submit(start);
  await review(item);
  await work('switch', '-q', 'upstream');
  await commit('later', { file: text({ 2: 'other', 14: 'later' }) });
  await publish('HEAD');
  const { entry } = await drain(item.id);
  assert.equal(entry.state, 'landed', entry.reason);
  const landed = await repo.run('show', 'main:file');
  assert.equal(`${landed}\n`, text({ 2: 'other', 14: 'later', 25: 'wanted' }));
});

for (const mergeMethod of methods) {
  for (const conflicts of [true, false]) {
    for (const lost of ['before', 'during']) {
      it(`drops a predecessor whose approval lapsed ${lost} landing (${mergeMethod}, conflicts ${conflicts})`, async () => {
        await using t = await createTestServices();
        const repo = await lab(t, { mergeMethod, conflicts });
        const { commit, publish, submit, review, drain, run, jobs } = repo;
        const start = await commit('start', { file: 'one\n' });
        await publish('HEAD');
        await commit('lapsed', { lapsed: 'lapsed\n' });
        const old = await submit(start);
        await review(old);
        await commit('approved', { wanted: 'wanted\n' });
        if (lost === 'before') {
          t.clock.advance(31 * 86400000);
          await processProject(repo.ctx, repo.p);
          await control(
            repo.ctx,
            { action: 'grant', id: repo.p.id },
            'person:operator',
            true
          );
        }
        const next = await submit(old.head, old.id);
        await review(next);
        const { entry, asked } = await drain(next.id, {
          // The queue holds what it continues, which has no approval any more,
          // so a person is asked.
          approve: lost === 'before',
          async authorize() {
            if (lost === 'during') {
              const { id, metadata } = /** @type {any} */ (
                await jobs.latestReview(old.id)
              );
              await t.store.run('UPDATE jobs SET metadata=? WHERE id=?', [
                JSON.stringify({ ...metadata, verdict: 'CHANGES REQUESTED' }),
                id,
              ]);
            }
          },
        });
        const files = await run('ls-tree', '--name-only', 'main');
        assert.doesNotMatch(files, /lapsed/, entry.state);
        if (lost === 'during' || mergeMethod === 'keep') {
          assert.equal(entry.state, 'failed');
          assert.match(
            String(entry.reason),
            lost === 'during' && mergeMethod !== 'keep'
              ? /earlier approval in the reviewed range/
              : /reviewed range/
          );
          return;
        }
        assert.match(String(asked), /is in the queue and still missing/);
        assert.equal(entry.state, 'landed', entry.reason);
        assert.match(files, /wanted/);
      });
    }
  }
}

for (const target of ['unmoved', 'moved']) {
  it(`lands a second round that merged the target without a repair (${target} target)`, async () => {
    await using t = await createTestServices();
    const repo = await lab(t, {});
    const { commit, work, publish, submit, review, drain } = repo;
    const start = await commit('start', { file: 'one\n' });
    await publish('HEAD');
    await commit('rejected', { secret: 'hunter2\n' });
    const rejected = await submit(start);
    await review(rejected, 'CHANGES REQUESTED');
    await work('switch', '-qC', 'upstream', start);
    await commit('other', { other: 'other\n' });
    await publish('HEAD');
    await work('switch', '-qC', 'fix', rejected.head);
    await work('merge', '-q', '--no-edit', 'upstream');
    await work('rm', '-q', 'secret');
    await commit('fixed', { wanted: 'wanted\n' });
    const fix = await submit(start, rejected.id);
    await t.store.run('UPDATE jobs SET review_root=? WHERE id=?', [
      rejected.id,
      fix.id,
    ]);
    await review(fix);
    if (target === 'moved') {
      await work('switch', '-q', 'upstream');
      await commit('later', { later: 'later\n' });
      await publish('HEAD');
    }
    const { entry } = await drain(fix.id);
    assert.equal(entry.state, 'landed', entry.reason);
    assert.equal(entry.repair, undefined);
    const log = await repo.history();
    assert.doesNotMatch(log, /hunter2|rejected/);
    const files = await repo.run('ls-tree', '--name-only', 'main');
    assert.match(files, /^other$/m);
    assert.match(files, /^wanted$/m);
  });
}

it('rejects an answer that brings back a line the target replaced', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, { ...repairs });
  const { commit, work, publish, submit, review, drain, run } = repo;
  const start = await commit('start', { file: 'top\nend\n' });
  await commit('other', { file: 'top\nother\nend\n' });
  await work('branch', 'upstream');
  await publish('upstream');
  await work('switch', '-qC', 'topic', start);
  await commit('approved', { wanted: 'wanted\n' });
  await work('merge', '-q', '--no-edit', 'upstream');
  await commit('more', { file: 'top\nother\nwanted\nend\n' });
  const item = await submit(start);
  await review(item);
  await work('switch', '-q', 'upstream');
  await commit('undo other', { file: 'top\nlater\nend\n' });
  await publish('HEAD');
  const { entry } = await drain(item.id, {
    verdict: 'APPROVED',
    answers: [['later\nother\nwanted\n'], ['later\nwanted\n']],
  });
  assert.equal(entry.state, 'landed', entry.reason);
  assert.equal(entry.repair?.attempts.length, 2);
  const text = await run('show', 'main:file');
  assert.equal(text, 'top\nlater\nwanted\nend');

  // Without a review of this exact result, the leader refuses it as well.
  const expected = await work('rev-parse', 'upstream');
  await work('switch', '-qC', 'candidate', 'upstream');
  const head = await commit('candidate', {
    file: 'top\nlater\nother\nwanted\nend\n',
    wanted: 'wanted\n',
  });
  const env = { PATH: process.env.PATH ?? '', HOME: t.paths.home };
  await assert.rejects(
    assertCandidate(
      { cwd: join(t.paths.home, 'checkout'), env },
      {
        expected,
        head,
        method: 'squash',
        reviewed: item.head,
        reviewedBase: start,
      }
    ),
    /differs from the reviewed change in file\./
  );
});

it('refuses a fast-forward of rejected work prepared before the upgrade', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, {});
  const { commit, work, publish, submit, review, history, ctx, p } = repo;
  const start = await commit('start', { file: 'one\n' });
  await publish('HEAD');
  await commit('rejected', { secret: 'hunter2\n' });
  const rejected = await submit(start);
  await review(rejected, 'CHANGES REQUESTED');
  await work('rm', '-q', 'secret');
  await commit('fixed', { wanted: 'wanted\n' });
  const fix = await submit(start, rejected.id);
  await t.store.run('UPDATE jobs SET review_root=? WHERE id=?', [
    rejected.id,
    fix.id,
  ]);
  await review(fix);
  const lane = await readLane(ctx, p);
  const old = structuredClone(lane);
  const [entry] = lane.entries;
  delete entry.reworked;
  Object.assign(entry, {
    state: 'landing',
    direct: true,
    base: start,
    branch: `vespiary/${fix.id}`,
    candidate: fix.head,
    checkedHead: fix.head,
    checkedBase: start,
    checks: [],
    approved: 'person:operator',
    approvedBase: start,
    approvedHead: fix.head,
    actor: 'person:operator',
  });
  await saveLane(ctx, old, lane);
  await processProject(ctx, p);
  const after = await readLane(ctx, p);
  assert.equal(after.entries[0].state, 'failed');
  assert.match(String(after.entries[0].reason), /Retry to build a new one/);
  const log = await history();
  assert.doesNotMatch(log, /hunter2/);
});

for (const revoked of [false, true]) {
  it(`checks the removed round's approval before keeping its history (revoked ${revoked})`, async () => {
    await using t = await createTestServices();
    const repo = await lab(t, { mergeMethod: 'keep' });
    const { commit, work, publish, submit, review, drain, run, ctx } = repo;
    const start = await commit('start', { file: 'one\n' });
    await publish('HEAD');
    await commit('first', { first: 'first\n' });
    const first = await submit(start);
    await review(first);
    await control(ctx, { action: 'remove', id: first.id }, 'owner', true);
    await commit('fix', { second: 'second\n' });
    const fix = await submit(first.head, first.id);
    await review(fix);
    await work('switch', '-qC', 'target', start);
    const target = await commit('target', { target: 'target\n' });
    await publish('HEAD');
    const { entry } = await drain(fix.id, {
      async authorize() {
        if (revoked) {
          const approval = await repo.jobs.latestReview(first.id);
          assert.ok(approval);
          await t.store.run('UPDATE jobs SET metadata=? WHERE id=?', [
            JSON.stringify({
              ...approval.metadata,
              verdict: 'CHANGES REQUESTED',
            }),
            approval.id,
          ]);
        }
      },
    });
    if (revoked) {
      assert.equal(entry.state, 'failed');
      assert.match(
        String(entry.reason),
        /earlier approval in the reviewed range/
      );
      const tip = await run('rev-parse', 'main');
      assert.equal(tip, target);
      return;
    }
    assert.equal(entry.state, 'landed', entry.reason);
    assert.equal(entry.reviewedBase, start);
    const parents = await run('show', '-s', '--format=%P', 'main');
    assert.equal(parents, `${target} ${fix.head}`);
  });
}

for (const legacy of [false, true]) {
  it(`requires a full autopilot review after a rejected round on a removed approval (legacy ${legacy})`, async () => {
    await using t = await createTestServices();
    const repo = await lab(t, { mergeMethod: 'keep' });
    const { commit, work, publish, submit, review, drain, jobs, ctx } = repo;
    const start = await commit('start', { file: 'one\n' });
    await publish('HEAD');
    await commit('first', { first: 'first\n' });
    const first = await submit(start);
    await review(first);
    await control(ctx, { action: 'remove', id: first.id }, 'owner', true);
    await commit('rejected', { temporary: 'rejected\n', second: 'second\n' });
    const root = await submit(first.head, first.id);
    await review(root, 'CHANGES REQUESTED');
    await work('rm', '-q', 'temporary');
    await commit('fixed', { third: 'third\n' });
    const fix = await submit(root.head, root.id);
    const job = await jobs.get(fix.id);
    const metadata = {
      ...job.metadata,
      ...(!legacy && { originalBase: first.head, lastReviewed: root.head }),
    };
    await t.store.run(
      "UPDATE jobs SET review_root=?, created_by='review-autopilot', metadata=? WHERE id=?",
      [root.id, JSON.stringify(metadata), fix.id]
    );
    await review(fix);
    const approval = await jobs.latestReview(fix.id);
    assert.ok(approval);
    assert.equal(approval.metadata.reviewBase, first.head);
    // A review dispatched before the upgrade inspected only the fix.
    await t.store.run('UPDATE jobs SET metadata=? WHERE id=?', [
      JSON.stringify({ ...approval.metadata, reviewBase: root.head }),
      approval.id,
    ]);
    const managed = await jobs.get(fix.id);
    await assert.rejects(currentApproval(ctx, repo.p, managed), /complete fix/);
    await t.store.run('UPDATE jobs SET metadata=? WHERE id=?', [
      JSON.stringify(approval.metadata),
      approval.id,
    ]);
    const { entry } = await drain(fix.id);
    assert.equal(entry.state, 'landed', entry.reason);
    assert.equal(entry.reviewedBase, start);
    const log = await repo.history();
    assert.doesNotMatch(log, /rejected/);
    const files = await repo.run('ls-tree', '--name-only', 'main');
    assert.equal(files, 'file\nfirst\nsecond\nthird');
  });
}
