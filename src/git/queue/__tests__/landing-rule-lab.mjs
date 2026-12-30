import assert from 'node:assert/strict';

import { control } from '../control.mjs';
import { assertCandidate } from '../reviewed-range.mjs';

/** @import { GitOptions } from '#executor/types.d.ts' */
/** @import { Lab } from './queue-lab.mjs' */

export const checks = [['npm', 'test']];

/** Merge methods, and whether another review may cover a difference.
 * @type {{mergeMethod:string,conflicts:boolean}[]} */
export const policies = [
  { mergeMethod: 'squash', conflicts: true },
  { mergeMethod: 'squash', conflicts: false },
  { mergeMethod: 'keep', conflicts: true },
  { mergeMethod: 'keep', conflicts: false },
  { mergeMethod: 'rebase', conflicts: true },
  { mergeMethod: 'rebase', conflicts: false },
];

export const differs = /differs from the reviewed change in \S/;

/** @param {Lab} repo - Checkout
 * @returns {GitOptions} Git access of a leader */
export const options = ({ root, t }) => ({
  cwd: root,
  env: { PATH: process.env.PATH ?? '', HOME: t.paths.home },
});

/** Hand the leader a candidate an executor without the rule could send.
 * @param {Lab} repo - Checkout
 * @param {{mergeMethod:string,expected:string,tree:string,reviewed:string,reviewedBase:string}} candidate - Content and reviewed range */
export async function offer(repo, candidate) {
  const { mergeMethod, expected, tree, reviewed, reviewedBase } = candidate;
  const parents = mergeMethod === 'keep' ? ['-p', reviewed] : [];
  const head = await repo.work(
    'commit-tree',
    tree,
    '-p',
    expected,
    ...parents,
    '-m',
    'candidate'
  );
  const target = { expected, head, method: mergeMethod };
  await assertCandidate(options(repo), { ...target, reviewed, reviewedBase });
}

/** The queue stops without a review, and the target stays as it is.
 * @param {Lab} repo - Fixture
 * @param {string} id - Queue entry */
export async function parks({ run, drain }, id) {
  const before = await run('rev-parse', 'main');
  const { entry, reviews } = await drain(id, { verdict: 'APPROVED' });
  assert.equal(entry.state, 'failed', entry.reason);
  assert.match(String(entry.reason), differs);
  assert.equal(reviews, 0);
  const after = await run('rev-parse', 'main');
  assert.equal(after, before);
}

/** The exact result lands, but only once a review of its own approves it.
 * @param {Lab} repo - Fixture
 * @param {string} id - Queue entry */
export async function landsAfterReview({ ctx, run, drain }, id) {
  const before = await run('rev-parse', 'main');
  const first = await drain(id, { verdict: 'BLOCKER' });
  assert.equal(first.reviews, 1, first.entry.reason);
  assert.equal(first.entry.state, 'failed');
  assert.match(String(first.entry.reason), /review rejected the result in \S/);
  const after = await run('rev-parse', 'main');
  assert.equal(after, before);
  await control(ctx, { action: 'retry', id }, 'owner', true);
  const second = await drain(id, { verdict: 'APPROVED' });
  assert.equal(second.reviews, 1);
  assert.equal(second.entry.state, 'landed', second.entry.reason);
}
