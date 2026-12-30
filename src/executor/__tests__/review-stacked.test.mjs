import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { git } from '#test/executor.mjs';

import { job, project, setup } from './workspace-fixture.mjs';

/** @param {string} source - Repository
 * @param {string} name - File and subject
 * @returns {Promise<string>} The new commit */
const commit = async (source, name) => {
  await writeFile(join(source, name), `${name}\n`);
  git(source, ['add', name]);
  git(source, ['commit', '-q', '-m', name]);
  return git(source, ['rev-parse', 'HEAD']);
};

/** Where the branch under the work stands when the review starts. */
const LOWER = ['at the start of the work', 'part way up it', 'at its head'];

for (const [index, where] of LOWER.entries()) {
  it(`lists all of stacked work while the branch under it is ${where}`, async t => {
    const { source, manager } = await setup(t);
    git(source, ['checkout', '-q', '-b', 'lower']);
    const start = await commit(source, 'lower');
    git(source, ['checkout', '-q', '-b', 'upper']);
    const part = await commit(source, 'first');
    const head = await commit(source, 'second');
    git(source, ['update-ref', 'refs/heads/lower', [start, part, head][index]]);
    git(source, ['checkout', '-q', 'main']);

    const workspace = await manager.prepare(
      job('j_review', {
        kind: 'review',
        mode: 'ro',
        parentId: 'j_upper',
        baseRef: head,
        metadata: {
          reviewCommit: head,
          reviewBase: start,
          reviewBaseRef: 'lower',
          reviewStacked: true,
        },
      }),
      project(source)
    );

    assert.deepEqual(workspace.reviewFiles, ['first', 'second']);
    assert.doesNotMatch(
      workspace.baseUpdate ?? '',
      new RegExp(`Use (${part}|${head}) as the base`)
    );
  });
}

it('lists a change of the branch below that the work took in and dropped', async t => {
  const { source, manager } = await setup(t);
  git(source, ['checkout', '-q', '-b', 'lower']);
  const start = await commit(source, 'lower');
  git(source, ['checkout', '-q', '-b', 'upper']);
  const own = await commit(source, 'own');
  git(source, ['checkout', '-q', 'lower']);
  const later = await commit(source, 'later');
  const head = git(source, [
    'commit-tree',
    `${own}^{tree}`,
    '-p',
    own,
    '-p',
    later,
    '-m',
    'take in',
  ]);
  git(source, ['update-ref', 'refs/heads/upper', head]);
  git(source, ['checkout', '-q', 'main']);

  const workspace = await manager.prepare(
    job('j_review', {
      kind: 'review',
      mode: 'ro',
      parentId: 'j_upper',
      baseRef: head,
      metadata: {
        reviewCommit: head,
        reviewBase: start,
        reviewBaseRef: 'lower',
        reviewStacked: true,
      },
    }),
    project(source)
  );

  assert.deepEqual(workspace.reviewFiles, ['own', 'later']);
  const told = workspace.baseUpdate ?? '';
  assert.ok(told.includes(`Use ${start} as the base`), told);
  assert.ok(told.includes(`from ${later} to HEAD`), told);
});

it('stops where the start of stacked work is gone', async t => {
  const { source, manager } = await setup(t);
  git(source, ['checkout', '-q', '-b', 'lower']);
  await commit(source, 'lower');
  git(source, ['checkout', '-q', '-b', 'upper']);
  const head = await commit(source, 'own');
  git(source, ['checkout', '-q', 'main']);
  const hosted = {
    ...project(source),
    sourceKind: /** @type {const} */ ('git'),
    source: `file://${source}`,
  };
  const task = job('j_review', {
    kind: 'review',
    mode: 'ro',
    parentId: 'j_upper',
    baseRef: head,
    metadata: {
      reviewCommit: head,
      reviewBase: 'f'.repeat(head.length),
      reviewBaseRef: 'lower',
      reviewStacked: true,
    },
  });

  await assert.rejects(manager.prepare(task, hosted));
});
