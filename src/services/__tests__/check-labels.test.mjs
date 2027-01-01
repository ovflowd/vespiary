/** @import { Run } from '../check-labels.mjs' */

import assert from 'node:assert/strict';
import { it } from 'node:test';

import { labelsOf, statsOf, testRuns, testTimes } from '../check-labels.mjs';

const DAY = 86_400_000;
const now = 1000 * DAY;
const limits = { now, slowMs: 300_000 };

/** Runs from the newest to the oldest, one a day.
 * @param {string} results - A letter each: p, f or x for a flake
 * @param {(n:number)=>Partial<Run>} [more] - What else is known of a run
 * @returns {Run[]} */
const runsOf = (results, more = () => ({})) =>
  Array.from(results, (letter, n) => ({
    run: String(n),
    jobId: null,
    node: '',
    sha: `sha-${n}`,
    branch: 'main',
    event: '',
    at: now - n * DAY,
    durationMs: 1000,
    result: /** @type {const} */ ({ p: 'passed', f: 'failed', x: 'flaky' })[
      /** @type {'p'|'f'|'x'} */ (letter)
    ],
    failures: null,
    tests: [],
    ...more(n),
  }));

/** @param {number} from - The newest slow run
 * @returns {(n:number)=>Partial<Run>} */
const took = from => n => ({ durationMs: n >= from ? 400_000 : 1000 });
/** @param {string[]} names
 * @returns {(n:number)=>Partial<Run>} */
const on = names => n => ({ branch: names[n % names.length] });
/** @param {string} test
 * @param {object} [extra]
 * @returns {Run['tests'][number]} */
const listed = (test, extra) => ({
  test,
  name: test,
  folder: '',
  result: 'failed',
  durationMs: null,
  ...extra,
});

it('is flaky after two commits that failed and passed', () => {
  assert.deepEqual(labelsOf(runsOf('ppxppp'), limits), []);
  assert.deepEqual(labelsOf(runsOf('pxpxpp'), limits), ['flaky']);
  const same = runsOf('pfpppfpppp', n => ({
    sha: `sha-${Math.floor(n / 2)}`,
  }));
  assert.deepEqual(labelsOf(same, limits), ['flaky']);
  const once = runsOf('xxpppp', n => ({ sha: n < 2 ? 'one' : `sha-${n}` }));
  assert.deepEqual(labelsOf(once, limits), [], 'one commit says it once');
});

it('says nothing about fewer than five commits, however often they ran', () => {
  const four = runsOf('xxxx', took(0));
  assert.deepEqual(labelsOf(four, limits), []);
  const often = runsOf('x'.repeat(20), n => ({
    sha: `sha-${n % 4}`,
    durationMs: 400_000,
  }));
  assert.deepEqual(labelsOf(often, limits), []);
  assert.deepEqual(labelsOf(runsOf('xxxxx', took(0)), limits), [
    'flaky',
    'slow',
  ]);
});

/** @returns {Partial<Run>} */
const sameCommit = () => ({ sha: 'one' });
/** @param {number} n
 * @returns {Partial<Run>} */
const otherNode = n => ({ sha: 'one', node: `${n}` });
/** @param {number} n
 * @returns {Partial<Run>} */
const otherBranch = n => ({ sha: 'one', branch: `${n}` });

it('counts one result for each commit and branch', () => {
  /** @param {string} results @param {(n:number)=>Partial<Run>} more
   * @returns {number[]} */
  const sums = (results, more) => {
    const { runs, passed, failed, flaky } = statsOf(runsOf(results, more));
    return [runs, passed, failed, flaky];
  };
  assert.deepEqual(sums('pppp', sameCommit), [1, 1, 0, 0]);
  assert.deepEqual(sums('ffff', sameCommit), [1, 0, 1, 0]);
  assert.deepEqual(sums('pfpp', sameCommit), [1, 0, 0, 1]);
  // Another node, or another event, proves no flake, and a pass hides nothing.
  assert.deepEqual(sums('pf', otherNode), [1, 0, 1, 0]);
  assert.deepEqual(sums('pp', otherBranch), [2, 2, 0, 0]);
  // Ten runs of one commit weigh as much as one of the others.
  const times = runsOf('p'.repeat(12), n => ({
    sha: n < 10 ? 'one' : `sha-${n}`,
    durationMs: n < 10 ? 9000 : 1000,
  }));
  assert.equal(statsOf(times).medianMs, 1000);
});

it('a check that depends on the branch is no flake', () => {
  const apart = runsOf('fpfpfpfpfp', n => ({
    sha: `sha-${n >> 1}`,
    branch: n % 2 ? 'next' : 'main',
  }));
  assert.deepEqual(labelsOf(apart, limits), []);
  const { failed, flaky } = statsOf(apart);
  assert.deepEqual([failed, flaky], [5, 0]);
  // A flake on one branch does not excuse a failure on the other.
  const mixed = [
    ...runsOf('xxxx', () => ({ branch: 'next' })),
    ...runsOf('ffff'),
  ];
  const sums = statsOf(mixed);
  assert.deepEqual([sums.failed, sums.flaky], [4, 4]);
});

it('is slow by commits, not by runs', () => {
  // One slow commit that ran often beside fast ones, and the other way round.
  const often = runsOf('p'.repeat(24), n => ({
    sha: n < 14 ? 'one' : `sha-${n}`,
    durationMs: n < 14 ? 400_000 : 1000,
  }));
  assert.deepEqual(labelsOf(often, limits), []);
  const recent = runsOf('p'.repeat(24), n => ({
    sha: n < 11 ? 'one' : `sha-${n}`,
    durationMs: n < 11 ? 1000 : 400_000,
  }));
  assert.deepEqual(labelsOf(recent, limits), ['slow']);
});

it('is slow by what passed, unless nothing did', () => {
  const quick = runsOf('fpfpfpfpfpf', n => ({
    durationMs: n % 2 ? 400_000 : 1000,
  }));
  assert.deepEqual(labelsOf(quick, limits), ['slow', 'breaks']);
  assert.equal(statsOf(quick).medianMs, 400_000);
  assert.deepEqual(labelsOf(runsOf('fffff', took(0)), limits), ['slow']);
});

it('a commit that another node passes is no break of its own', () => {
  // Each commit is red on one node and green on the other.
  const beside = runsOf('fpfpfpfpfp', n => ({
    sha: `sha-${n >> 1}`,
    node: `${n % 2}`,
  }));
  assert.deepEqual(labelsOf(beside, limits), []);
});

it('is slow while it usually takes too long, until ten runs were faster', () => {
  const runs = 'p'.repeat(24);
  assert.deepEqual(labelsOf(runsOf(runs, took(0)), limits), ['slow']);
  assert.deepEqual(labelsOf(runsOf(runs, took(9)), limits), ['slow']);
  assert.deepEqual(labelsOf(runsOf(runs, took(10)), limits), []);
  const peak = runsOf(runs, n => ({ durationMs: n ? 1000 : 400_000 }));
  assert.deepEqual(labelsOf(peak, limits), [], 'one slow machine');
  assert.deepEqual(labelsOf([], limits), []);
});

it('breaks often after three breaks, not after one that stayed red', () => {
  assert.deepEqual(labelsOf(runsOf('fffffp'), limits), []);
  assert.deepEqual(labelsOf(runsOf('fpfpp'), limits), []);
  assert.deepEqual(labelsOf(runsOf('fpfffpfp'), limits), ['breaks']);
  assert.deepEqual(
    labelsOf(runsOf('fpfpf'), limits),
    [],
    'the oldest is unknown'
  );
  const mixed = runsOf('fpfpfp', n => ({ at: now - (n ? 61 + n : 0) * DAY }));
  assert.deepEqual(labelsOf(mixed, limits), ['breaks'], 'it broke again today');
  const flakes = runsOf('fpfpfp').map(run =>
    run.result === 'failed' ? { ...run, sha: 'one' } : run
  );
  const passed = { ...runsOf('p')[0], sha: 'one', at: now - 9 * DAY };
  assert.deepEqual(
    labelsOf([...flakes, passed], limits),
    [],
    'one flaky commit'
  );
  const old = runsOf('fpfpfp', n => ({ at: now - (61 + n) * DAY }));
  assert.deepEqual(labelsOf(old, limits), [], '60 quiet days');
});

it('breaks often only on one branch', () => {
  // `next` stays red beside a green `main`.
  const beside = runsOf('fpfpfpfp', on(['next', 'main']));
  assert.deepEqual(labelsOf(beside, limits), []);
  // A nightly run that is always red beside pushes that are green.
  const nightly = runsOf('fpfpfpfp', n => ({
    event: n % 2 ? 'push' : 'schedule',
  }));
  assert.deepEqual(labelsOf(nightly, limits), []);
  const both = runsOf('fpppfpppfppp', on(['next', 'main']));
  assert.deepEqual(labelsOf(both, limits), ['breaks']);
});

it('is not slow for a test that took long once', () => {
  const slow = listed('a', { result: 'passed', durationMs: 31_000 });
  const short = { now, slowMs: 30_000 };
  /** @param {(n:number)=>boolean} long - In which runs it took long
   * @returns {string[]} */
  const labels = long => {
    const runs = runsOf('p'.repeat(24), n => ({
      failures: 0,
      tests: long(n) ? [slow] : [],
    }));
    return labelsOf(testRuns(runs, 'a'), short, testTimes(runs, 'a'));
  };
  assert.deepEqual(
    labels(n => n === 3),
    []
  );
  assert.deepEqual(
    labels(n => n % 4 > 0),
    ['slow']
  );
});

it('takes no test for fast because nothing read a run', () => {
  const slow = listed('a', { result: 'passed', durationMs: 31_000 });
  const short = { now, slowMs: 30_000 };
  /** @param {string} results - Of the runs
   * @param {(n:number)=>Partial<Run>} more - What is known of each
   * @returns {string[]} */
  const labels = (results, more) => {
    const runs = runsOf(results, more);
    return labelsOf(testRuns(runs, 'a'), short, testTimes(runs, 'a'));
  };
  /** @param {number|null} failures - Of the twelve newest, that name no test
   * @returns {string[]} */
  const after = failures =>
    labels('p'.repeat(24), n =>
      n < 12 ? { failures } : { failures: 0, tests: [slow] }
    );
  assert.deepEqual(after(null), ['slow']);
  assert.deepEqual(after(0), []);
  // One time beside many runs that nothing read says nothing either.
  assert.deepEqual(
    labels('pppppp', n => ({ tests: n ? [] : [slow] })),
    []
  );
  const most = labels('ppppp', n => ({ tests: n === 4 ? [] : [slow] }));
  assert.deepEqual(most, ['slow'], 'four of five are enough');
});

it('calls a test flaky at its second flake, if its check ran often enough', () => {
  // Nobody knew the test before, so no other run names it.
  const flake = listed('a', { result: 'flaky' });
  const runs = runsOf('pppxx', n => ({ tests: n > 2 ? [flake] : [] }));
  const own = testRuns(runs, 'a');
  assert.deepEqual(labelsOf(own, { ...limits, tried: true }), ['flaky']);
  assert.deepEqual(labelsOf(own, { ...limits, tried: false }), []);
  const once = testRuns(runs.slice(0, 4), 'a');
  assert.deepEqual(labelsOf(once, { ...limits, tried: true }), []);
});

it('knows of a test only what its rows say', () => {
  const runs = runsOf('pfffx', n => ({
    failures: [null, 1, 2, null, 1][n],
    tests: [
      [],
      [listed('b')],
      [listed('b')],
      [],
      [listed('a', { result: 'flaky' })],
    ][n],
  }));
  const seen = testRuns(runs, 'a').map(run => [run.run, run.result]);
  assert.deepEqual(seen, [['4', 'flaky']]);
});
