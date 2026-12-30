/** @import { Workspace } from '../workspace-types.d.ts' */
/** @import { TestContext } from 'node:test' */

import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { git } from '#test/executor.mjs';

import { job, project, setup } from './workspace-fixture.mjs';

/**
 * A hosted project whose work took in the fix on `release` and undid it.
 *
 * @param {TestContext} t - Cleanup
 * @param {boolean} [isolated] - Run Git in the test jail
 * @returns {Promise<{ source: string, clone: string, first: string,
 *   target: string, head: string, plumb: (from: string, parents: string[]) => string,
 *   review: (name: string, checked: boolean, standIn?: string,
 *   given?: { start?: string, metadata?: Record<string,unknown> }) =>
 *   Promise<Workspace> }>} The repositories, the commits and how to review them
 */
const undone = async (t, isolated = false) => {
  const { source, manager, deps } = await setup(t, isolated);
  const repo = {
    ...project(source),
    sourceKind: /** @type {const} */ ('git'),
    source: `file://${source}`,
  };
  /** @param {string} name - File
   * @returns {Promise<string>} The commit that adds it
   */
  const add = async name => {
    await writeFile(join(source, name), `${name}\n`);
    git(source, ['add', name]);
    git(source, ['commit', '--quiet', '-m', name]);
    return git(source, ['rev-parse', 'HEAD']);
  };
  /**
   * @param {string} from - Whose files it has
   * @param {string[]} parents - Its parents
   * @returns {string} A new commit on no branch
   */
  const plumb = (from, parents) =>
    git(source, [
      'commit-tree',
      `${from}^{tree}`,
      ...parents.flatMap(parent => ['-p', parent]),
      '-m',
      'x',
    ]);
  git(source, ['checkout', '--quiet', '-b', 'release']);
  const target = await add('auth.js');
  git(source, ['checkout', '--quiet', '-b', 'work', 'main']);
  const first = await add('feature.js');
  const head = plumb(first, [first, target]);
  git(source, ['update-ref', 'refs/heads/work', head]);
  git(source, ['checkout', '--quiet', '--force', 'main']);
  await manager.prepare(job('j_author'), repo);
  let reviews = 0;

  /**
   * @param {string} reviewBaseRef - The target, as the work named it
   * @param {boolean} checkReviewBase - Whether nobody approved the start
   * @param {string} [standIn] - The commit the primary sends for the target
   * @param {{start?:string,metadata?:Record<string,unknown>}} [given] - Where
   * the work started, if not at its first commit, and what else the job says
   * @returns {Promise<Workspace>} The prepared review
   */
  const review = (reviewBaseRef, checkReviewBase, standIn, given = {}) => {
    const { start = first, metadata } = given;
    reviews += 1;
    return manager.prepare(
      job(`j_review${reviews}`, {
        kind: 'review',
        mode: 'ro',
        parentId: 'j_author',
        baseRef: head,
        standIn,
        metadata: {
          reviewCommit: head,
          reviewBase: start,
          reviewBaseRef,
          checkReviewBase,
          ...metadata,
        },
      }),
      repo
    );
  };
  const clone = deps.paths.repo('demo');

  return { source, clone, first, target, head, plumb, review };
};

/** @param {string} name - A target the host does not have
 * @returns {{name:string,message:RegExp}} How a review of it ends */
const gone = name => ({
  name: 'PermanentJobError',
  message: new RegExp(
    `^the target branch is gone: the host has no branch or tag ${name}\\. .*queue the work again`
  ),
});

for (const checkReviewBase of [true, false]) {
  const how = `(checked start ${checkReviewBase})`;

  it(`takes no branch that a job made for the target ${how}`, async t => {
    const h = await undone(t);
    git(h.clone, ['branch', 'next', h.head]);

    await assert.rejects(h.review('next', checkReviewBase), gone('next'));
  });

  it(`takes no tag that a job made for the target ${how}`, async t => {
    const h = await undone(t);
    git(h.clone, ['tag', 'v9', h.head]);

    await assert.rejects(h.review('v9', checkReviewBase), gone('v9'));
  });

  it(`stops when the target branch is gone from the host ${how}`, async t => {
    const h = await undone(t);
    const files = checkReviewBase ? ['auth.js', 'feature.js'] : ['auth.js'];
    const before = await h.review('release', checkReviewBase);
    assert.deepEqual(before.reviewFiles, files);
    git(h.source, ['branch', '--quiet', '-D', 'release']);

    await assert.rejects(h.review('release', checkReviewBase), gone('release'));
  });

  it(`takes the primary's commit for a branch the host lacks ${how}`, async t => {
    const h = await undone(t);
    // Where a job left its own branch of that name does not count.
    git(h.clone, ['branch', 'lower', h.head]);

    // Stacked work shows all of itself, and what it dropped of the branch below.
    const review = await h.review('lower', checkReviewBase, h.target);

    assert.deepEqual(review.reviewFiles, ['auth.js', 'feature.js']);
  });

  it(`keeps the start of the work with the primary's commit ${how}`, async t => {
    const h = await undone(t);
    const main = git(h.source, ['rev-parse', 'main']);

    // The job below can take commits of the work above into its branch.
    const review = await h.review('lower', checkReviewBase, h.first, {
      start: main,
    });

    assert.deepEqual(review.reviewFiles, ['feature.js']);
  });

  it(`takes no commit for the target from the metadata ${how}`, async t => {
    const h = await undone(t);
    const reviewStandIn = { job: 'j_lower', commit: h.target };

    const review = h.review('lower', checkReviewBase, undefined, {
      metadata: { reviewStandIn },
    });

    await assert.rejects(review, gone('lower'));
  });

  it(`takes the host's branch over the primary's commit ${how}`, async t => {
    const h = await undone(t);
    const files = checkReviewBase ? ['auth.js', 'feature.js'] : ['auth.js'];

    // The reviewed commit itself would leave nothing to review.
    const review = await h.review('release', checkReviewBase, h.head);

    assert.deepEqual(review.reviewFiles, files);
  });

  it(`compares with a full commit id as written ${how}`, async t => {
    const h = await undone(t);

    const review = await h.review(h.target, checkReviewBase);

    assert.ok(review.reviewFiles?.includes('auth.js'));
  });

  it(`takes a full id in capitals too ${how}`, async t => {
    const h = await undone(t);

    const review = await h.review(h.target.toUpperCase(), checkReviewBase);

    assert.ok(review.reviewFiles?.includes('auth.js'));
  });

  it(`compares with the commit of a tag named by its id ${how}`, async t => {
    const h = await undone(t);
    // What `git rev-parse` prints for an annotated tag.
    git(h.source, ['tag', '-a', '-m', 'v2', 'v2', h.target]);
    const tag = git(h.source, ['rev-parse', 'refs/tags/v2']);

    const review = await h.review(tag, checkReviewBase);

    assert.ok(review.reviewFiles?.includes('auth.js'));
    assert.ok(!review.baseUpdate?.includes('has moved'), review.baseUpdate);
    assert.ok(!review.baseUpdate?.includes(tag), review.baseUpdate);
  });

  it(`looks up no shortened commit id ${how}`, async t => {
    const h = await undone(t);
    const short = h.target.slice(0, 12);

    await assert.rejects(h.review(short, checkReviewBase), gone(short));
  });
}

for (const isolated of [false, true]) {
  it(`asks the host where its tag is (isolated ${isolated})`, async t => {
    const h = await undone(t, isolated);
    // A job's own tag stays in the clone, whatever the host says.
    git(h.clone, ['tag', 'v1', h.head]);
    // On no branch, so no fetch of branches brings it.
    const tagged = h.plumb(h.target, [h.target]);
    git(h.source, ['tag', '-a', '-m', 'v1', 'v1', tagged]);

    for (const name of ['v1', 'refs/tags/v1']) {
      const review = await h.review(name, true);

      assert.deepEqual(review.reviewFiles, ['auth.js', 'feature.js'], name);
      assert.ok(review.baseUpdate?.includes(tagged), review.baseUpdate);
    }
  });
}

it('shows all of the work on a stand-in, whichever merge base Git picks', async t => {
  const { source, manager } = await setup(t);
  const repo = {
    ...project(source),
    sourceKind: /** @type {const} */ ('git'),
    source: `file://${source}`,
  };
  /** @param {string} name - File
   * @param {Record<string,string>} [env] - Commit dates
   * @returns {Promise<string>} The commit that adds it
   */
  const add = async (name, env) => {
    await writeFile(join(source, name), `${name}\n`);
    git(source, ['add', name]);
    git(source, ['commit', '--quiet', '-m', name], env);
    return git(source, ['rev-parse', 'HEAD']);
  };
  /** @param {string} branch - New branch
   * @param {string} from - Where it starts
   * @returns {string} What git printed */
  const start = (branch, from) =>
    git(source, ['checkout', '--quiet', '-b', branch, from]);
  /** @param {string} into - Whose merge it is, so that the two differ
   * @returns {string} What git printed */
  const take = into =>
    git(source, ['merge', '--quiet', '--no-ff', '-m', into, side]);

  // Dated late, so that Git picks it as the merge base of the two below.
  start('side', 'main');
  const side = await add('side.js', {
    GIT_COMMITTER_DATE: '2099-01-01T00:00:00Z',
  });
  start('lower', 'main');
  const first = await add('lower.js');
  start('upper', first);
  take('upper');
  const head = await add('upper.js');
  git(source, ['checkout', '--quiet', 'lower']);
  take('lower');
  const standIn = git(source, ['rev-parse', 'HEAD']);
  git(source, ['checkout', '--quiet', 'main']);
  await manager.prepare(job('j_author'), repo);
  git(source, ['branch', '--quiet', '-D', 'lower']);

  const review = await manager.prepare(
    job('j_review', {
      kind: 'review',
      mode: 'ro',
      parentId: 'j_author',
      baseRef: head,
      standIn,
      metadata: {
        reviewCommit: head,
        reviewBase: first,
        reviewBaseRef: 'lower',
        checkReviewBase: false,
      },
    }),
    repo
  );

  // Files of the branch below may show up too.
  const files = review.reviewFiles?.toSorted();
  assert.deepEqual(files, ['lower.js', 'side.js', 'upper.js']);
});
