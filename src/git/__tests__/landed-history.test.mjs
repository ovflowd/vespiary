import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { finalizeWorkspace } from '#executor/finalize.mjs';
import { git, gitTry } from '#executor/git.mjs';
import { createTestServices } from '#test/services.mjs';

import { control, readLane, saveLane } from '../merge.mjs';
import { processProject } from '../processor.mjs';
import { digest } from '../queue-policy.mjs';
import { assertCandidate } from '../reviewed-range.mjs';
import { repository } from './merge-repo.mjs';

const actor = { by: 'test' };
const methods = /** @type {const} */ (['squash', 'rebase', 'keep']);
const checks = [['npm', 'test']];
const repairs = {
  checks,
  repairModels: ['claude', 'codex'],
  maxRepairAttempts: 2,
};

/** Real repositories, queue and executor integration. Only model replies and
 * check results are scripted.
 * @param {import('#test/types.d.ts').TestServices} t - Scratch home
 * @param {object} policy - Queue settings */
async function lab(t, policy) {
  const { source, run } = await repository(t.paths.home);
  const { projects, queue, jobs } = t.services;
  /** @type {{authorize?:()=>Promise<void>}} */
  const hooks = {};
  const ctx = /** @type {import('#src/types.d.ts').ModuleContext} */ (
    /** @type {unknown} */ ({
      ...t,
      isLeader: () => true,
      async verifyLeader() {
        await hooks.authorize?.();
        return true;
      },
      log: { ...console, warn() {} },
    })
  );
  const p = await projects.create({
    name: 'demo',
    sourceKind: 'git',
    source,
    defaultBranch: 'main',
    pushBranches: true,
    providerOverrides: {
      review: { enabled: false },
      land: {
        enabled: true,
        requireSignature: false,
        approvalMode: 'standing',
        preparationConcurrency: 1,
        ...policy,
      },
    },
  });
  await control(ctx, { action: 'grant', id: p.id }, 'operator', true);
  const root = join(t.paths.home, 'checkout');
  const env = {
    PATH: process.env.PATH ?? '',
    HOME: t.paths.home,
    TMPDIR: t.paths.home,
    GIT_AUTHOR_NAME: 'Author',
    GIT_AUTHOR_EMAIL: 'author@example.org',
    GIT_COMMITTER_NAME: 'Author',
    GIT_COMMITTER_EMAIL: 'author@example.org',
  };
  await run('clone', '-q', source, root);
  /** @param {string[]} args - Checkout command */
  const work = async (...args) => {
    const out = await git(args, { cwd: root, env });
    return out.trim();
  };
  /** @param {string} name - Subject
   * @param {Record<string,string>} files - New content
   * @returns {Promise<string>} Commit on the current branch */
  async function commit(name, files) {
    for (const [path, text] of Object.entries(files)) {
      await writeFile(join(root, path), text);
    }
    await work('add', '-A');
    await work('commit', '-q', '--allow-empty', '-m', name);
    return work('rev-parse', 'HEAD');
  }
  /** @param {string} resultSummary - Reply
   * @param {object} metadata - Git evidence */
  async function finish(resultSummary, metadata) {
    const job = await queue.lease({ nodeId: 'node' });
    assert.ok(job);
    await queue.complete(job.id, job.leaseToken, {
      resultSummary,
      metadata: { mergeSource: digest(source), ...metadata },
    });
  }
  /** Publish the checkout as finished work.
   * @param {string} baseCommit - Where its reviewer starts
   * @param {string} [parentId] - Continued work */
  async function submit(baseCommit, parentId) {
    const head = await work('rev-parse', 'HEAD');
    const job = await queue.enqueue(
      { project: p.id, title: 'work', prompt: 'edit', parentId },
      actor
    );
    const branch = `vespiary/${job.id}`;
    await work('push', '-q', 'origin', `HEAD:refs/heads/${branch}`);
    await finish('Done', {
      commit: head,
      baseCommit,
      pushed: true,
      mergeBranch: branch,
    });
    return { id: job.id, head };
  }
  /** @param {{id:string,head:string}} item - Submitted work
   * @param {string} [verdict] - Review outcome */
  async function review({ id, head }, verdict = 'APPROVED') {
    await queue.enqueue(
      {
        project: p.id,
        title: 'review',
        prompt: 'review',
        kind: 'review',
        parentId: id,
        mode: 'ro',
      },
      actor
    );
    await finish(verdict, { baseCommit: head });
    if (verdict === 'APPROVED') {
      await control(ctx, { action: 'add', id }, 'owner', true);
    }
  }
  /** @param {string} name - Target branch commit to publish */
  const publish = name => work('push', '-qf', 'origin', `${name}:main`);
  /** @param {import('#services/types.d.ts').Job} job - Integration */
  async function integrate(job) {
    const baseCommit = String(job.baseRef);
    const branch = `vespiary/${job.id}`;
    await work('fetch', '-q', 'origin');
    await work('switch', '-qfC', branch, baseCommit);
    const result = await finalizeWorkspace(
      /** @type {any} */ ({ run: git, probe: gitTry, worktreeEnv: () => env }),
      /** @type {any} */ ({
        workspace: { root, isGit: true, branch, baseCommit },
        job,
        gitUser: { name: 'Queue', email: 'queue@example.org' },
      })
    );
    const { error, ...evidence } = result;
    if (result.committed && !error) {
      await work('push', '-q', 'origin', `HEAD:refs/heads/${branch}`);
    }
    return {
      ...evidence,
      baseCommit,
      mergeBranch: branch,
      gitError: error,
      pushed: result.committed && !error,
    };
  }
  /** Drive one entry until it settles.
   * @param {string} id - Queue entry
   * @param {{answers?:string[][],verdict?:string,authorize?:()=>Promise<void>}} [replies] - Repair workers, lightweight review, and a change during the last check before the push */
  async function drain(id, replies = {}) {
    const { answers = [], verdict = 'BLOCKER' } = replies;
    hooks.authorize = replies.authorize;
    let reviews = 0;
    for (let i = 0; i < 40; i++) {
      await processProject(ctx, p);
      const lane = await readLane(ctx, p);
      const entry = lane.entries.find(e => e.id === id);
      assert.ok(entry);
      if (['landed', 'failed', 'landed-equivalent'].includes(entry.state)) {
        return { entry, reviews };
      }
      let job = await queue.lease({ nodeId: 'node' });
      while (job) {
        /** @type {object} */
        let metadata = { baseCommit: job.baseRef };
        let text = 'INTEGRATED';
        if (job.metadata.mergeHead) {
          metadata = await integrate(job);
        } else if (job.title.startsWith('Lightweight review')) {
          reviews++;
          text = verdict;
        } else if (job.metadata.hunkOnly) {
          text = JSON.stringify(answers.shift() ?? []);
        } else {
          metadata = { ...metadata, mergeReport: ['ok'] };
        }
        await queue.complete(job.id, job.leaseToken, {
          resultSummary: text,
          metadata: { mergeSource: digest(source), ...metadata },
        });
        job = await queue.lease({ nodeId: 'node' });
      }
    }
    return assert.fail('The entry never settled');
  }
  /** Everything the target's history ever contained. */
  const history = () => run('log', '-p', '-m', '--format=commit %s', 'main');
  return {
    t,
    p,
    ctx,
    run,
    work,
    commit,
    submit,
    review,
    publish,
    drain,
    history,
    jobs,
  };
}

/** Work whose two commits both conflict with the target.
 * @param {Awaited<ReturnType<typeof lab>>} repo - Checkout */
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
    const { entry } = await drain(item.id, {
      verdict: 'APPROVED',
      answers: [['target\nwanted\nunapproved\n'], ['target\nwanted\n']],
    });
    if (mergeMethod === 'keep') {
      assert.equal(entry.state, 'failed');
      assert.match(String(entry.reason), /outside the reviewed range/);
    } else {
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
      it(`parks work that would undo a revert on the target (${mergeMethod}, conflicts ${conflicts}, ${removed})`, async () => {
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
        const before = await repo.run('rev-parse', 'main');
        const { entry } = await drain(item.id, { verdict: 'APPROVED' });
        assert.equal(entry.state, 'failed');
        assert.match(String(entry.reason), /restore a change the target/);
        const after = await repo.run('rev-parse', 'main');
        assert.equal(after, before);
      });
    }
  }
}

it('lands merged work after the target changed the same file again', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, {});
  const { commit, work, publish, submit, review, drain } = repo;
  const lines = Array.from({ length: 30 }, (_, i) => `line ${i}`);
  /** @param {Record<number,string>} edits - Replaced lines */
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
            'operator',
            true
          );
        }
        const next = await submit(old.head, old.id);
        await review(next);
        const { entry } = await drain(next.id, {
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

for (const scenario of ['unlanded parent', 'reverted work']) {
  it(`compares merged work with its whole approval (${scenario})`, async () => {
    await using t = await createTestServices();
    const { commit, work, publish, submit } = await lab(t, {});
    const start = await commit('start', { file: 'one\n' });
    const parent = await commit('parent', { first: 'first\n' });
    const reverted = scenario === 'reverted work';
    await work('switch', '-qc', 'upstream', reverted ? parent : start);
    await commit('other', { other: 'other\n' });
    await work('switch', '-qC', 'topic', parent);
    await commit('approved', { wanted: 'wanted\n' });
    await work('merge', '-q', '--no-edit', 'upstream');
    await work('switch', '-q', 'upstream');
    if (reverted) {
      await work('revert', '--no-edit', parent);
    }
    const expected = await work('rev-parse', 'HEAD');
    await publish('HEAD');
    await work('switch', '-q', 'topic');
    const reviewedBase = reverted ? start : parent;
    const { head } = await submit(reviewedBase);
    /** @param {Record<string,string>} files - Candidate content */
    async function verify(files) {
      await work('switch', '-qC', 'candidate', expected);
      const candidate = await commit('candidate', files);
      const env = { PATH: process.env.PATH ?? '', HOME: t.paths.home };
      await assertCandidate(
        { cwd: join(t.paths.home, 'checkout'), env },
        {
          expected,
          head: candidate,
          method: 'squash',
          reviewed: head,
          reviewedBase,
        }
      );
    }
    const part = { wanted: 'wanted\n' };
    const whole = { ...part, first: 'first\n' };
    // An unlanded parent is not approved, while reverted work still is.
    await verify(reverted ? whole : part);
    await assert.rejects(
      verify(reverted ? part : whole),
      /differs from the reviewed change/
    );
  });
}

it('refuses a repair that brings back a change the target reverted', async () => {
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

  // The leader refuses the first answer even if an older executor allowed it.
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
        repaired: true,
      }
    ),
    /restore a change the target removed/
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
    approved: 'operator',
    approvedBase: start,
    approvedHead: fix.head,
    actor: 'operator',
  });
  await saveLane(ctx, old, lane);
  await processProject(ctx, p);
  const after = await readLane(ctx, p);
  assert.equal(after.entries[0].state, 'failed');
  assert.match(String(after.entries[0].reason), /Retry to build a new one/);
  const log = await history();
  assert.doesNotMatch(log, /hunter2/);
});
