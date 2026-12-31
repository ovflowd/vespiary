/** What the counted runs of a step, or of one test in it, add up to. */

import { DAY_MS } from '#core/constants.mjs';

/** @import { Result, TestResult } from './check-results.mjs' */
/** `seen` says that the runner printed what is known of the tests, and no report has it.
 * @typedef {{run:string,seen?:boolean,jobId:string|null,node:string,sha:string|null,branch:string,event:string,at:number,durationMs:number|null,result:Result,failures:number|null,tests:TestResult[]}} Run */
/** One result counts for each commit on each branch, however often it ran.
 * @typedef {{runs:number,passed:number,failed:number,flaky:number,medianMs:number|null,longestMs:number|null}} Stats `flaky` counts commits, `medianMs` is of what passed */
/** @typedef {'flaky'|'slow'|'breaks'} Label */

/** Results below which nothing is said about a step or a test. */
const RESULTS_MIN = 5;
/** Commits on which something failed and passed before it is known as flaky. */
const FLAKY_COMMITS = 2;
/** Faster results in a row that end "slow". */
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

/** Another node can lack something, another event can test more, and a check can
 * depend on the branch. So only two results of the same kind tell a flake.
 * @param {Run[]} runs - Counted runs of one commit on one branch
 * @returns {Result} The worst that is known */
function verdictOf(runs) {
  if (runs.every(run => run.result === 'passed')) {
    return 'passed';
  }
  const alike = Map.groupBy(runs, ({ node, event }) => `${node} ${event}`);
  const both = [...alike.values()].some(
    own => new Set(own.map(run => run.result)).size > 1
  );
  return both || runs.some(run => run.result === 'flaky') ? 'flaky' : 'failed';
}

/** @param {Run} run - Counted run
 * @returns {string} Its commit on its branch */
const commitOf = run => `${run.branch} ${run.sha}`;

/** Somebody can repeat a check as often as they like, so all runs of a commit on
 * a branch are one result: the newest run, with the worst that is known.
 * @param {Run[]} runs - Counted runs, newest first
 * @returns {Run[]} One for each commit and branch */
export function perCommit(runs) {
  const commits = Map.groupBy(runs, commitOf);
  return Array.from(commits.values(), own => ({
    ...own[0],
    result: verdictOf(own),
  }));
}

/** @param {Run[]} results - One for each commit and branch
 * @returns {number} Commits on which it failed and passed */
const flakesIn = results =>
  new Set(results.filter(run => run.result === 'flaky').map(run => run.sha))
    .size;

/** A check that fails can end early or hang, so what passed says how long it
 * takes.
 * @param {Run[]} results - One for each commit and branch
 * @returns {Run[]} Those that passed, or all if none did */
const typical = results => {
  const passed = results.filter(run => run.result === 'passed');
  return passed.length ? passed : results;
};

/** @param {Run[]} results - One for each commit and branch
 * @returns {boolean} Whether they are enough to say something */
export const enough = results => results.length >= RESULTS_MIN;

/** @param {Run[]} runs - Counted runs, newest first
 * @returns {Stats} Their sum */
export function statsOf(runs) {
  const results = perCommit(runs);
  const times = timesOf(results);
  /** @type {(result:Result)=>number} */
  const count = result => results.filter(run => run.result === result).length;
  return {
    runs: results.length,
    passed: count('passed'),
    failed: count('failed'),
    flaky: flakesIn(results),
    medianMs: median(timesOf(typical(results))),
    longestMs: times.length ? Math.max(...times) : null,
  };
}

/** Only a row says how a test went. A run without one can have skipped it, or
 * ended before it, so it is neither a pass nor a failure.
 * @param {Run[]} runs - Counted runs of its step
 * @param {string} test - Id
 * @returns {Run[]} The runs that say how the test went */
export const testRuns = (runs, test) =>
  runs.flatMap(run => {
    const own = run.tests.find(item => item.test === test);
    return own
      ? [{ ...run, result: own.result, durationMs: own.durationMs }]
      : [];
  });

/** Every long time is kept, unless not all that failed is listed. So in another
 * run the test did not take long, whether it ran or not. That can end the label
 * "slow" early, and never start it.
 * @param {Run[]} runs - Counted runs of its step
 * @param {string} test - Id
 * @returns {Run[]} The runs that say something about its time */
export const testTimes = (runs, test) =>
  runs.flatMap(run => {
    const [own] = testRuns([run], test);
    if (own) {
      const quick = own.result === 'passed' ? 0 : null;
      return [{ ...own, durationMs: own.durationMs ?? quick }];
    }
    const listed = run.tests.filter(item => item.result !== 'passed').length;
    return run.result === 'passed' || run.failures === listed
      ? [{ ...run, result: 'passed', durationMs: null }]
      : [];
  });

/** One break can stay for many commits, so it counts where a pass came before.
 * @param {Run[]} runs - Results on one branch, newest first, without flakes
 * @param {number} now - Clock
 * @returns {boolean} Whether it broke often, and not only long ago */
function breaksOften(runs, now) {
  const breaks = runs.filter(
    (run, i) => run.result === 'failed' && runs[i + 1]?.result === 'passed'
  );
  return breaks.length >= BREAKS && now - breaks[0].at < QUIET_MS;
}

/** Of a test only long times are kept, so a pass without one was fast. That is
 * only known if something read the tests of the run. The others count as fast
 * too as long as there are few times to go by.
 * @param {Run[]} runs - Results
 * @returns {number[]} Times to compare with a limit */
function pacesOf(runs) {
  const paces = runs.map(run =>
    run.durationMs === null && run.result === 'passed'
      ? { ...run, durationMs: 0 }
      : run
  );
  const read = paces.filter(
    (run, i) => runs[i].durationMs !== null || run.failures !== null
  );
  return timesOf(read.length < RESULTS_MIN ? paces : read);
}

/** @param {Run[]} results - One for each commit and branch
 * @param {number} slowMs - From when it is slow
 * @returns {boolean} Whether it usually takes that long, also lately */
function isSlow(results, slowMs) {
  const paces = pacesOf(typical(results));
  return (
    enough(results) &&
    Number(median(paces)) > slowMs &&
    paces.slice(0, SLOW_RUNS).some(time => time > slowMs)
  );
}

/** The numbers are guesses. A label ends at the latest when the runs behind it
 * are no longer among those that count. It is information: nothing is left out,
 * and no result changes, because of one.
 * @param {Run[]} runs - Counted runs of a step or a test, newest first
 * @param {{now:number,slowMs:number,tried?:boolean}} limits - Clock, from when it is slow, and of a test whether its step has enough results: each flake is proof by itself, however few runs name the test
 * @param {Run[]} [timed] - The runs that say something about its time, if they are others
 * @returns {Label[]} What to say about it */
export function labelsOf(runs, { now, slowMs, tried }, timed = runs) {
  const results = perCommit(runs);
  /** @type {Label[]} */
  const labels = [];
  if ((tried ?? enough(results)) && flakesIn(results) >= FLAKY_COMMITS) {
    labels.push('flaky');
  }
  if (isSlow(perCommit(timed), slowMs)) {
    labels.push('slow');
  }
  // Each break has a commit that failed, and most tests have none.
  if (results.filter(run => run.result === 'failed').length < BREAKS) {
    return labels;
  }
  const flakes = new Set(
    results.filter(run => run.result === 'flaky').map(commitOf)
  );
  const steady = runs.filter(run => !flakes.has(commitOf(run)));
  // Beside a green branch, one that stays red would look like many breaks. The
  // same goes for a nightly run beside each push.
  const lines = Map.groupBy(steady, run => `${run.branch} ${run.event}`);
  if ([...lines.values()].some(own => breaksOften(perCommit(own), now))) {
    labels.push('breaks');
  }
  return labels;
}
