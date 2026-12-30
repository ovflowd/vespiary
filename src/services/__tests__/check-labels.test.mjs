/** @import { Run } from '../check-labels.mjs' */

import assert from 'node:assert/strict';
import { it } from 'node:test';

import { labelsOf, testRuns } from '../check-labels.mjs';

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
  const same = runsOf('pfpppf', n => ({ sha: `sha-${Math.floor(n / 2)}` }));
  assert.deepEqual(labelsOf(same, limits), ['flaky']);
  const once = runsOf('xx', () => ({ sha: 'one' }));
  assert.deepEqual(labelsOf(once, limits), [], 'one commit says it once');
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
  const once = runsOf('p'.repeat(24), n => ({ tests: n === 3 ? [slow] : [] }));
  const short = { now, slowMs: 30_000 };
  assert.deepEqual(labelsOf(testRuns(once, 'a'), short), []);
  const most = runsOf('p'.repeat(24), n => ({ tests: n % 4 ? [slow] : [] }));
  assert.deepEqual(labelsOf(testRuns(most, 'a'), short), ['slow']);
});

it('knows of a test only what its runs prove', () => {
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
  assert.deepEqual(seen, [
    ['0', 'passed'],
    ['1', 'passed'],
    ['4', 'flaky'],
  ]);
});
