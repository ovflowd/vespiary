import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createProject, createTestServices } from '#test/services.mjs';

const by = { by: 'test' };
const start = 'a'.repeat(40);
const head = 'b'.repeat(40);

/** Lease a review of finished work that was built on `ref`.
 * @param {string} branch - Branch that another job writes
 * @param {string} ref - What the reviewed work was built on
 * @param {string|null} fallback - Stored default branch
 * @returns {Promise<unknown>} Whether the node is told to read all of it */
async function marked(branch, ref, fallback) {
  await using t = await createTestServices();
  const { queue } = t.services;
  const project = await createProject(t.services);
  await t.store.run('UPDATE projects SET default_branch=? WHERE id=?', [
    fallback,
    project.id,
  ]);

  // The job under the work only has to exist: its branch is what counts.
  const lower = await queue.enqueue(
    { project: project.id, title: 'Lower', prompt: 'Change' },
    by
  );
  await queue.cancel(lower.id, by);
  await t.store.run('UPDATE jobs SET branch=? WHERE id=?', [branch, lower.id]);
  const work = await queue.enqueue(
    { project: project.id, title: 'Upper', prompt: 'Change', branch: 'upper' },
    by
  );
  const author = await queue.lease({ nodeId: 'node' });
  assert.equal(author?.id, work.id);
  await queue.complete(work.id, author.leaseToken, {
    metadata: { commit: head, baseCommit: start },
  });
  await t.store.run('UPDATE jobs SET base_ref=? WHERE id=?', [ref, work.id]);

  const review = await queue.enqueue(
    {
      project: project.id,
      title: 'Review',
      prompt: 'Inspect',
      kind: 'review',
      parentId: work.id,
      mode: 'ro',
    },
    by
  );
  const lease = await queue.lease({ nodeId: 'node' });
  assert.equal(lease?.id, review.id);
  return lease.metadata.reviewStacked;
}

for (const [title, branch, ref, fallback, expected] of /** @type {const} */ ([
  ["a job's branch", 'lower', 'lower', 'main', true],
  ["a job's branch by its remote name", 'lower', 'origin/lower', 'main', true],
  ['one when no default branch is stored', 'lower', 'lower', null, true],
  ['a branch that no job writes', 'lower', 'release', 'main', false],
  ['the default branch, even written by a job', 'main', 'main', 'main', false],
])) {
  it(`marks a review of work on ${title}: ${expected}`, async () => {
    const mark = await marked(branch, ref, fallback);
    assert.equal(mark, expected);
  });
}
