import assert from 'node:assert/strict';
import { mkdtempDisposable } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

import { gitTry } from '#executor/git.mjs';

import { assertCandidate } from '../reviewed-range.mjs';
import {
  createHistory,
  crossed,
  grow,
  hostile,
  judge,
  land,
  ordinary,
} from './landing-histories.mjs';

/** @import { Profile } from './types.d.ts' */

/** Run more histories with VESPIARY_LANDING_SEEDS, a first and a last seed such
 * as 0-999. The suite only keeps a few, on most of which an earlier version of
 * the queue lost content.
 * @param {number[]} fixed - Seeds of the suite
 * @returns {number[]} Seeds to run */
const seeds = fixed => {
  const range = /^(\d+)-(\d+)$/.exec(process.env.VESPIARY_LANDING_SEEDS ?? '');
  if (!range) {
    return fixed;
  }
  const [first, last] = range.slice(1).map(Number);

  return Array.from({ length: last - first + 1 }, (_, i) => first + i);
};

const policies = ['squash', 'keep', 'rebase'].flatMap(mergeMethod =>
  [true, false].map(conflicts => ({ mergeMethod, conflicts }))
);

/** @param {Profile} profile - Kind of project
 * @param {number} seed - History
 * @returns {Promise<string[]>} How every policy ended */
const check = async (profile, seed) => {
  await using home = await mkdtempDisposable(join(tmpdir(), 'vsp-landing-'));
  const history = await createHistory(home.path, seed, profile);
  const review = await grow(history);
  const { fork, head, base } = review;
  const outcomes = [];
  for (const policy of policies) {
    const landing = await land(history, review, policy);
    outcomes.push(landing.outcome);
    if (['landed', 'unchanged'].includes(landing.outcome)) {
      const problems = await judge(history, review, landing);
      assert.deepEqual(problems, [], `${policy.mergeMethod}, seed ${seed}`);
    }
  }
  // What an executor without the rule could send.
  const { options, run } = history;
  const merges = [
    [`--merge-base=${fork}`, base, head],
    [base, head],
  ];
  const trees = [`${head}^{tree}`];
  for (const args of merges) {
    const tree = await gitTry(['merge-tree', '--write-tree', ...args], options);
    trees.push(...(tree ? [tree.trim()] : []));
  }
  for (const tree of trees) {
    const candidate = await run('commit-tree', tree, '-p', base, '-m', 'other');
    const target = { method: 'squash', reviewed: head, reviewedBase: fork };
    const refused = await assertCandidate(options, {
      ...target,
      expected: base,
      head: candidate,
    }).catch(error => String(error));
    if (!refused) {
      const problems = await judge(history, review, {
        outcome: 'landed',
        result: candidate,
      });
      assert.deepEqual(problems, [], `the leader accepted ${tree}`);
    }
  }
  return outcomes;
};

for (const seed of seeds([4, 5, 64, 69, 72, 78])) {
  it(`never loses content in a hostile history (seed ${seed})`, async t => {
    const outcomes = await check(hostile, seed);
    t.diagnostic(outcomes.join(' '));
  });
}

for (const seed of seeds([0, 12, 13])) {
  it(`never loses content with several merge bases (seed ${seed})`, async t => {
    const outcomes = await check(crossed, seed);
    t.diagnostic(outcomes.join(' '));
  });
}

for (const seed of seeds([0, 1])) {
  it(`never loses content in an ordinary history (seed ${seed})`, async t => {
    const outcomes = await check(ordinary, seed);
    t.diagnostic(outcomes.join(' '));
  });
}
