/** @import { Workspace } from '../workspace-types.d.ts' */
/** @import { LeasedJob } from '#services/types.d.ts' */
/** @import { Policy } from '#services/review/prompts.mjs' */

import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { validateFindings } from '#src/review/contract.mjs';
import { reviewPrompt } from '#src/review/review-prompt.mjs';
import { git } from '#test/executor.mjs';
import { report } from '#test/review.mjs';
import { createTestServices } from '#test/services.mjs';

import { compareTarget } from '../base-freshness.mjs';
import { promptText } from '../prompt.mjs';
import { prepareReview } from '../review-base.mjs';
import { createWorkspaceContext } from '../workspace-context.mjs';
import { job, project, setup } from './workspace-fixture.mjs';

it('leases a queued review after main advances without changing the reviewed diff', async t => {
  const { source, manager } = await setup(t);
  await using test = await createTestServices();
  const { projects, queue } = test.services;
  const repo = await projects.create({
    name: 'demo',
    sourceKind: 'path',
    source,
  });
  const by = { by: 'test' };
  const work = await queue.enqueue(
    { project: repo.id, title: 'Edit', prompt: 'Change', branch: 'topic' },
    by
  );
  const author = await queue.lease({ nodeId: 'node' });
  assert.ok(author);
  const tree = await manager.prepare(author, repo);
  await writeFile(join(tree.cwd, 'README.md'), 'work');
  git(tree.cwd, ['commit', '-am', 'work']);
  const commit = git(tree.cwd, ['rev-parse', 'HEAD']);
  await queue.complete(work.id, author.leaseToken, {
    metadata: { commit, baseCommit: tree.baseCommit },
  });
  const queued = await queue.enqueue(
    {
      project: repo.id,
      title: 'Review',
      prompt: 'Inspect',
      kind: 'review',
      parentId: work.id,
    },
    by
  );
  await writeFile(join(source, 'other'), 'unrelated');
  git(source, ['add', 'other']);
  git(source, ['commit', '-m', 'advance main']);
  const review = await queue.lease({ nodeId: 'node' });
  assert.equal(review?.id, queued.id);
  assert.ok(review);
  const workspace = await manager.prepare(review, repo);
  assert.equal(git(workspace.cwd, ['rev-parse', 'HEAD']), commit);
  assert.equal(git(workspace.cwd, ['status', '--porcelain']), '');
  assert.deepEqual(workspace.reviewFiles, ['README.md']);
});

for (const reviewBaseRef of ['maintenance', null]) {
  it(`checks pinned conflicts against ${reviewBaseRef ?? 'default HEAD'}`, async t => {
    const { source, manager } = await setup(t);
    const original = await manager.prepare(job('j_work'), project(source));
    await writeFile(join(original.cwd, 'README.md'), 'work');
    git(original.cwd, ['commit', '-am', 'work']);
    const reviewCommit = git(original.cwd, ['rev-parse', 'HEAD']);
    git(source, ['commit', '--allow-empty', '-m', 'advance maintenance']);
    git(source, ['branch', 'maintenance']);
    await writeFile(join(source, 'README.md'), 'target');
    git(source, ['commit', '-am', 'advance main']);
    const review = job('j_target', {
      kind: 'review',
      mode: 'ro',
      parentId: 'j_work',
      baseRef: reviewCommit,
      metadata: { reviewCommit, reviewBaseRef },
    });
    const preparing = manager.prepare(review, project(source));
    if (reviewBaseRef === null) {
      await assert.rejects(
        preparing,
        /blocked: stale base.*Resolve merge conflicts/
      );
    } else {
      const workspace = await preparing;
      assert.equal(workspace.baseCommit, reviewCommit);
      assert.deepEqual(workspace.reviewFiles, ['README.md']);
      assert.ok(workspace.baseUpdate?.includes(String(original.baseCommit)));
    }
  });
}

/** @param {string} dir - Checkout
 * @param {Record<string,string>} files - Content by path
 * @returns {Promise<string>}
 */
const commit = async (dir, files) => {
  for (const [path, text] of Object.entries(files)) {
    await writeFile(join(dir, path), text);
  }
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'edit']);
  return git(dir, ['rev-parse', 'HEAD']);
};

for (const path of ['review preparation', 'finished-work comparison']) {
  it(`reports a moved-target conflict containing � during ${path}`, async t => {
    const { source, manager, deps } = await setup(t);
    const task = job('j_work');
    const workspace = await manager.prepare(task, project(source));
    const reviewCommit = await commit(workspace.root, {
      'README.md': 'work �\n',
    });
    const target = await commit(source, { 'README.md': 'target �\n' });
    const trusted = createWorkspaceContext({ ...deps, isolated: false });
    /** @type {typeof trusted} */
    const context = {
      ...trusted,
      run: (args, options) =>
        trusted.run(
          args,
          args[0] === 'hash-object' ? { ...options, timeoutMs: 1000 } : options
        ),
    };

    if (path === 'review preparation') {
      const review = job('j_review', { metadata: { reviewCommit } });
      await assert.rejects(
        prepareReview(context, workspace, review, { target }),
        /blocked: stale base.*Resolve merge conflicts with the target in README\.md/
      );
    } else {
      const result = await compareTarget(context, workspace, task, target);
      assert.deepEqual(result, {
        tested: workspace.baseCommit,
        conflicts: ['README.md'],
      });
    }
  });
}

for (const conflict of [false, true]) {
  it(`reviews only a fix's own changes after it took in the target (conflict ${conflict})`, async t => {
    const { source, manager, deps } = await setup(t);
    const repo = project(source);
    const start = git(source, ['rev-parse', 'HEAD']);
    const { root } = await manager.prepare(job('j_work'), repo);
    const reviewed = await commit(root, {
      feature: 'work\n',
      original: 'keep this branch change\n',
    });
    const target = await commit(source, {
      upstream: 'main\n',
      ...(conflict && { feature: 'main\n' }),
    });
    git(root, ['merge', '--no-commit', '-X', 'ours', target]);
    const head = await commit(root, { feature: 'fixed\n' });

    /** @param {string} reviewBase - Start of the review
     * @param {string} id - Review
     * @returns {Promise<Workspace>}
     */
    const check = (reviewBase, id) =>
      manager.prepare(
        job(id, {
          kind: 'review',
          mode: 'ro',
          parentId: 'j_work',
          baseRef: head,
          metadata: { reviewCommit: head, reviewBase, reviewBaseRef: 'main' },
        }),
        repo
      );
    const verify = await check(reviewed, 'j_verify');
    assert.deepEqual(verify.reviewFiles, ['feature']);
    const [, from] =
      /Use (\w+) as the base of the diff\./.exec(verify.baseUpdate ?? '') ?? [];
    const diff = git(verify.root, ['diff', from, head]);
    assert.match(diff, /^\+fixed$/m);
    assert.doesNotMatch(diff, /upstream/);
    const whole = await check(start, 'j_whole');
    const work = job('j_fix', {
      branch: 'topic',
      metadata: { baseCommit: start, commit: head },
    });
    const prior = {
      verdict: 'CHANGES REQUESTED',
      reviewedSha: reviewed,
      blockers: ['feature needs a fix'],
      minors: [],
      reviewId: 'j_previous',
      workId: 'j_work',
      head: reviewed,
    };
    const policy = /** @type {Policy} */ ({ convergence: 'converge' });
    const prompt = promptText(deps.paths, {
      job: /** @type {LeasedJob} */ (
        job('j_whole', {
          kind: 'review',
          mode: 'ro',
          parentId: 'j_fix',
          createdBy: 'review-autopilot',
          prompt: reviewPrompt(work, policy, [prior], { repair: true }),
        })
      ),
      project: repo,
      workspace: whole,
      push: false,
    });
    const [, base] = /Use (\w+) as the base of the diff/.exec(prompt) ?? [];
    assert.match(prompt, new RegExp(`Otherwise compare against ${start}\\.`));
    assert.match(prompt, /R01 verification/);
    assert.doesNotMatch(prompt, new RegExp(`changed since ${start}`));
    assert.match(prompt, /the same comparison base used to review the code/);
    /**
     * @param {string} comparison - Comparison base named in the instructions
     * @returns {string[]} Changed paths in index order.
     */
    const files = comparison =>
      git(whole.root, [
        'diff',
        '--no-ext-diff',
        '--no-textconv',
        '--name-only',
        '-z',
        comparison,
        head,
        '--',
      ])
        .slice(0, -1)
        .split('\0');
    const changed = files(base);
    const inherited = files(start);
    assert.deepEqual(changed, ['feature', 'original']);
    assert.deepEqual(whole.reviewFiles, changed);
    assert.deepEqual(inherited, ['feature', 'original', 'upstream']);
    /**
     * @param {string[] | number[]} inspected - Reported paths or indices
     * @returns {ReturnType<typeof validateFindings>} The validated report or rejection.
     */
    const validate = inspected =>
      validateFindings(
        report(head, [], inspected),
        head,
        whole.reviewFiles,
        whole.baseCommit
      );
    assert.deepEqual(validate(changed), { findings: [] });
    assert.deepEqual(validate(changed.map((_, i) => i)), { findings: [] });
    assert.deepEqual(validate(inherited), {
      findings: [],
      ignoredReviewFiles: ['upstream'],
    });
    assert.equal(
      validate(inherited.map((_, i) => i)).reason,
      'inspected.files[2] is an out-of-range index.'
    );
    assert.equal(
      validate(['feature']).reason,
      'inspected.files covers 1 of 2 changed files.'
    );
    assert.equal(
      validate([0]).reason,
      'inspected.files covers 1 of 2 changed files.'
    );

    await commit(source, { later: 'main\n' });
    const behind = await check(reviewed, 'j_behind');
    assert.deepEqual(behind.reviewFiles, ['feature']);
    assert.ok(
      behind.baseUpdate?.startsWith(`The work was checked on ${target}.`)
    );
  });
}

it('reviews the whole work when a fix only took in the target, and work that landed', async t => {
  const { source, manager } = await setup(t);
  const repo = project(source);
  const start = git(source, ['rev-parse', 'HEAD']);
  const { root } = await manager.prepare(job('j_work'), repo);
  const reviewed = await commit(root, { feature: 'work\n' });
  const target = await commit(source, { upstream: 'main\n' });
  git(root, ['merge', '--no-edit', target]);
  const head = git(root, ['rev-parse', 'HEAD']);
  /** @param {string} id - Review
   * @param {string} reviewBase - Start of the review
   * @returns {Promise<Workspace>}
   */
  const check = (id, reviewBase) =>
    manager.prepare(
      job(id, {
        kind: 'review',
        mode: 'ro',
        parentId: 'j_work',
        baseRef: head,
        metadata: { reviewCommit: head, reviewBase, reviewBaseRef: 'main' },
      }),
      repo
    );
  const disputed = await check('j_disputed', reviewed);
  assert.deepEqual(disputed.reviewFiles, ['feature']);
  assert.ok(disputed.baseUpdate?.startsWith(`Use ${target} as the base`));

  git(source, ['merge', '--ff-only', head]);
  const landed = await check('j_landed', start);
  assert.deepEqual(landed.reviewFiles, ['feature', 'upstream']);
  assert.equal(landed.baseUpdate, undefined);
});

it('starts a checked review at a commit of the target only', async t => {
  const { source, manager } = await setup(t);
  const repo = project(source);
  const target = git(source, ['rev-parse', 'HEAD']);
  const { root } = await manager.prepare(job('j_author'), repo);
  const first = await commit(root, { first: 'one\n' });
  const head = await commit(root, { second: 'two\n' });
  /** @param {string} id - Review
   * @param {string} reviewBase - Start it names
   * @returns {Promise<Workspace>}
   */
  const check = (id, reviewBase) =>
    manager.prepare(
      job(id, {
        kind: 'review',
        mode: 'ro',
        parentId: 'j_author',
        baseRef: head,
        metadata: {
          reviewCommit: head,
          reviewBase,
          reviewBaseRef: 'main',
          checkReviewBase: true,
        },
      }),
      repo
    );

  const later = await check('j_later', first);
  assert.deepEqual(later.reviewFiles, ['first', 'second']);
  assert.ok(later.baseUpdate?.startsWith(`Use ${target} as the base`));

  const known = await check('j_known', target);
  assert.deepEqual(known.reviewFiles, ['first', 'second']);
  assert.equal(known.baseUpdate, undefined);
});

it('names the newest target an agent merged itself as the base of its work', async t => {
  const { source, manager } = await setup(t);
  const repo = project(source);
  const task = job('j_merged', { metadata: {} });
  const root0 = git(source, ['rev-parse', 'HEAD']);
  git(source, ['commit', '--allow-empty', '-m', 'dropped later']);
  const workspace = await manager.prepare(task, repo);
  const start = workspace.baseCommit;
  const { root } = workspace;
  git(source, ['commit', '--allow-empty', '-m', 'first']);
  const merged = git(source, ['rev-parse', 'HEAD']);
  await writeFile(join(root, 'new'), 'work\n');
  const before = await manager.compareTarget(workspace, task, merged);
  assert.deepEqual(before, { tested: start, conflicts: [] });
  assert.equal(git(root, ['rev-parse', 'HEAD']), start);
  git(root, ['add', '.']);
  git(root, ['commit', '-m', 'work']);
  git(root, ['merge', '--no-edit', merged]);
  git(source, ['commit', '--allow-empty', '-m', 'second']);
  const target = git(source, ['rev-parse', 'HEAD']);
  const after = await manager.compareTarget(workspace, task, target);
  assert.deepEqual(after, { tested: merged, conflicts: [] });

  git(source, ['reset', '--hard', root0]);
  git(source, ['commit', '--allow-empty', '-m', 'rewritten']);
  const rewritten = git(source, ['rev-parse', 'HEAD']);
  const kept = await manager.compareTarget(workspace, task, rewritten);
  assert.deepEqual(kept, { tested: start, conflicts: [], kept: true });
});

for (const conflict of [false, true]) {
  it(`excludes inherited production changes from test-only repairs (conflict ${conflict})`, async t => {
    const { source, manager } = await setup(t);
    const repo = project(source);
    const original = await manager.prepare(job('j_work'), repo);
    await writeFile(join(original.cwd, 'save.test.mjs'), 'work\n');
    git(original.cwd, ['add', '.']);
    git(original.cwd, ['commit', '-m', 'work']);
    const fixCommit = git(original.cwd, ['rev-parse', 'HEAD']);
    await writeFile(join(source, 'production.mjs'), 'base\n');
    if (conflict) {
      await writeFile(join(source, 'save.test.mjs'), 'base\n');
    }
    git(source, ['add', '.']);
    git(source, ['commit', '-m', 'base']);
    const fix = job('j_fix', {
      title: 'repair',
      metadata: { fixOf: 'j_work', fixBranch: original.branch, fixCommit },
    });
    const workspace = await manager.prepare(fix, repo);
    assert.ok(workspace.integratedTree);
    await writeFile(join(workspace.cwd, 'save.test.mjs'), 'resolution\n');
    git(workspace.cwd, ['add', 'save.test.mjs']);
    const result = await manager.finalize({
      workspace,
      job: fix,
      push: false,
      gitUser: { name: 'test', email: null },
      signing: null,
      pushEnv: {},
    });
    assert.equal(result.error, null);
    assert.equal(result.testsOnlyFix, true);
  });
}

it('takes no reported start in place of the target it is checked against', async t => {
  const { source, manager } = await setup(t);
  const repo = {
    ...project(source),
    sourceKind: /** @type {const} */ ('git'),
    source: `file://${source}`,
  };
  const target = git(source, ['rev-parse', 'HEAD']);
  git(source, ['tag', 'v1', target]);
  const { root } = await manager.prepare(job('j_author'), repo);
  const first = await commit(root, { first: 'one\n' });
  const head = await commit(root, { second: 'two\n' });
  git(root, ['push', '-q', source, 'HEAD:refs/heads/work']);

  // However the primary wrote the target.
  const named = ['main', 'refs/heads/main', 'origin/main', target, 'v1', null];
  for (const [index, reviewBaseRef] of named.entries()) {
    const review = await manager.prepare(
      job(`j_review${index}`, {
        kind: 'review',
        mode: 'ro',
        parentId: 'j_author',
        baseRef: head,
        metadata: {
          reviewCommit: head,
          reviewBase: first,
          reviewBaseRef,
          checkReviewBase: true,
        },
      }),
      repo
    );
    assert.deepEqual(
      review.reviewFiles,
      ['first', 'second'],
      String(reviewBaseRef)
    );
  }
});
