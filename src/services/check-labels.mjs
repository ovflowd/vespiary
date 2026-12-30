/** What the counted runs of a step, or of one test in it, add up to. */

import { DAY_MS } from '#core/constants.mjs';

/** @import { Result, TestResult } from './check-results.mjs' */
/** @typedef {{run:string,jobId:string|null,node:string,sha:string|null,branch:string,event:string,at:number,durationMs:number|null,result:Result,failures:number|null,tests:TestResult[]}} Run */
/** @typedef {{runs:number,failures:number,failedCommits:number,flakyCommits:number,medianMs:number|null,longestMs:number|null}} Stats */
/** @typedef {'flaky'|'slow'|'breaks'} Label */

/** Commits on which something failed and passed before it is known as flaky. */
const FLAKY_COMMITS = 2;
/** Faster runs in a row that end "slow". */
const SLOW_RUNS = 10;
/** Breaks before something is said to break often, and the days that end it. */
const BREAKS = 3;
const QUIET_MS = 60 * DAY_MS;

/** @param {number[]} values - Times
 * @returns {number|null} The middle one */
function median(values) {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = sorted.length / 2;
  return sorted.length
    ? (sorted[Math.ceil(middle) - 1] + sorted[Math.floor(middle)]) / 2
    : null;
}

/** @param {Run[]} runs - Counted runs
 * @returns {number[]} Their times, as far as they are known */
const timesOf = runs =>
  runs.flatMap(({ durationMs }) => (durationMs === null ? [] : [durationMs]));

/** @param {Run[]} runs - Counted runs
 * @param {Result} result - How they went
 * @returns {Set<string|null>} Commits with such a run */
const commitsOf = (runs, result) =>
  new Set(runs.filter(run => run.result === result).map(run => run.sha));

/** Another node can lack something, and another event can test more. So only
 * two results of the same kind tell a flake.
 * @param {Run[]} runs - Counted runs
 * @returns {Set<string|null>} Commits on which it failed and passed */
function flakyCommits(runs) {
  const alike = Map.groupBy(runs, ({ node, event }) => `${node} ${event}`);
  return [...alike.values()].reduce(
    (found, own) =>
      found.union(
        commitsOf(own, 'failed').intersection(commitsOf(own, 'passed'))
      ),
    commitsOf(runs, 'flaky')
  );
}

/** @param {Run[]} runs - Counted runs
 * @returns {Stats} Their sum */
export function statsOf(runs) {
  const times = timesOf(runs);
  return {
    runs: runs.length,
    failures: runs.filter(run => run.result === 'failed').length,
    failedCommits: commitsOf(runs, 'failed').size,
    flakyCommits: flakyCommits(runs).size,
    medianMs: median(times),
    longestMs: times.length ? Math.max(...times) : null,
  };
}

/** Of a test, only a failure, a flake or a long time is kept. In a run without
 * a row it passed if the step did, or if all that failed is listed.
 * @param {Run[]} runs - Counted runs of its step
 * @param {string} test - Id
 * @returns {Run[]} The runs that say how the test went */
export const testRuns = (runs, test) =>
  runs.flatMap(run => {
    const own = run.tests.find(item => item.test === test);
    const listed = run.tests.filter(item => item.result !== 'passed').length;
    if (!own && run.result !== 'passed' && run.failures !== listed) {
      return [];
    }
    const { result, durationMs } = own ?? {
      result: /** @type {const} */ ('passed'),
      durationMs: null,
    };
    return [{ ...run, result, durationMs }];
  });

/** One break can stay for many commits, so it counts where a pass came before.
 * @param {Run[]} runs - Counted runs of one branch, newest first, without flakes
 * @param {number} now - Clock
 * @returns {boolean} Whether it broke often, and not only long ago */
function breaksOften(runs, now) {
  const breaks = runs.filter(
    (run, i) => run.result === 'failed' && runs[i + 1]?.result === 'passed'
  );
  return breaks.length >= BREAKS && now - breaks[0].at < QUIET_MS;
}

/** Of a test only long times are kept, so a pass without one was fast.
 * @param {Run[]} runs - Counted runs
 * @returns {number[]} Times to compare with a limit */
const pacesOf = runs =>
  timesOf(
    runs.map(run =>
      run.durationMs === null && run.result === 'passed'
        ? { ...run, durationMs: 0 }
        : run
    )
  );

/** The numbers are guesses. A label ends at the latest when the runs behind it
 * are no longer among those that count.
 * @param {Run[]} runs - Counted runs of a step or a test, newest first
 * @param {{now:number,slowMs:number}} limits - Clock, and from when it is slow
 * @returns {Label[]} What to say about it */
export function labelsOf(runs, { now, slowMs }) {
  /** @type {Label[]} */
  const labels = [];
  const flaky = flakyCommits(runs);
  if (flaky.size >= FLAKY_COMMITS) {
    labels.push('flaky');
  }
  const usual = Number(median(pacesOf(runs)));
  const recent = timesOf(runs.slice(0, SLOW_RUNS));
  if (usual > slowMs && recent.some(time => time > slowMs)) {
    labels.push('slow');
  }
  const steady = runs.filter(run => !flaky.has(run.sha));
  // Beside a green branch, one that stays red would look like many breaks. The
  // same goes for a nightly run beside each push.
  const lines = Map.groupBy(steady, run => `${run.branch} ${run.event}`);
  if ([...lines.values()].some(own => breaksOften(own, now))) {
    labels.push('breaks');
  }
  return labels;
}
