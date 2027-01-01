/** What people see of the checks of a project. */

import { parseRemote, repoWebUrl } from '#git/remote.mjs';
import { fromJson, num } from '#store/columns.mjs';
import { sqlList } from '#store/sql.mjs';

import { flakesOf, RECENT_MS } from './check-flakes.mjs';
import {
  enough,
  labelsOf,
  perCommit,
  statsOf,
  testTimes,
} from './check-labels.mjs';
import {
  counted,
  indexedBy,
  keptSince,
  kindOf,
  rowsOfRun,
  RUNS_KEPT,
} from './check-runs.mjs';
import { JOB_IDS_PER_QUERY, WORK_TRIES } from './constants.mjs';
import { KEEPER, LEARNED } from './review/followup-rules.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { Label, Run, Stats } from './check-labels.mjs' */
/** @import { Project, ServiceDeps } from './types.d.ts' */
/** @import { Result, StepResult, TestResult } from './check-results.mjs' */
/** @import { Counted } from './check-runs.mjs' */
/** @import { Remembered } from './check-flakes.mjs' */
/** @typedef {{at:number,branch:string,result:Result|'unclear',durationMs:number|null,jobId:string|null,url:string|null,satellite:boolean}} ShownRun `satellite` says that nobody but such a node saw the result */
/** @typedef {{jobId:string,title:string,at:number}} StoppedChange */
/** `running` has a job that repairs it, `watching` waits for the runs after a
 * repair, `person` needs one after two repairs.
 * @typedef {{state:'running',jobId:string}|{state:'watching',at:number}|{state:'person'}} Repair */
/** `seen` says that only the runner printed its name, `flakedAt` when it last
 * passed and failed on one commit.
 * @typedef {Pick<TestResult,'name'|'folder'> & Pick<Stats,'failed'|'flaky'|'longestMs'> & {id:string,labels:Label[],seen?:boolean,flakedAt?:number,repair?:Repair}} ShownTest */
/** @typedef {Pick<StepResult,'kind'|'name'> & {id:string,labels:Label[],share:{passed:number,of:number}|null,failed:number,flaky:number,usualMs:number|null,unclear:number,silent:Silence[],stopped:number,runs:ShownRun[],changes:StoppedChange[],tests:ShownTest[]}} CheckOverview */
/** The newest commits on a branch, all without a result. The branch is only named if the check has several.
 * @typedef {{branch:string|null,commits:number}} Silence */
/** What explains a failure: only checks with a label, or with a test that has one.
 * @typedef {Pick<CheckOverview,'id'|'name'|'labels'|'flaky'|'usualMs'|'tests'>} KnownCheck */
/** A check that failed in a job, with the tests its report names, if it has one.
 * The list is empty if some of them are not stored: then nobody can tell what else failed.
 * @typedef {{jobId:string,check:string,tests:string[]|null}} JobFailure */

/** From when a step or a test is slow. The numbers are guesses. */
const SLOW_STEP_MS = 5 * 60_000;
const SLOW_TEST_MS = 30_000;
/** Commits in a row without a result before a check needs a look. */
const SILENT_MIN = 3;
/** Tests shown of one step, the ones with a label first. What a runner printed has
 * places of its own, so that it takes none from a report. */
const TESTS_SHOWN = 10;

/** @param {Pick<Project,'source'|'sourceKind'>} project - Its repository
 * @returns {string|null} Where GitHub shows its runs */
function runsPage({ source, sourceKind }) {
  try {
    const repo = sourceKind === 'git' ? parseRemote(source) : null;
    return repo?.host === 'github.com'
      ? `${repoWebUrl(repo)}/actions/runs/`
      : null;
  } catch {
    // A malformed remote has no page.
    return null;
  }
}

/** Work that did not land has no commit on a branch, so it is counted in
 * changes: one piece of work with its fix rounds, however often it was tried. A
 * check of the queue counts if its commit was that of one piece of work, not for
 * the target or a batch. A deleted job no longer says which work it was for, so
 * its failures do not count.
 * @param {ServiceDeps} deps - Database
 * @param {string} project - Project id
 * @returns {Promise<Map<string,Row[]>>} The changes of each step, the newest first, 24 at most, each with how many there are */
async function stoppedBy({ store, clock }, project) {
  // `IS NOT DISTINCT FROM` says the same as `=` here, and no index serves it, so
  // PostgreSQL looks for `w` and `r` by their id. By their project, it can read
  // all its jobs for every failed row while the statistics know hardly any.
  const rows = await store.all(
    `WITH failed AS (
      SELECT h.item,h.kind,h.name,h.at,COALESCE(r.id,w.id) AS job_id,COALESCE(r.title,w.title) AS title,
      COALESCE(w.review_root,w.id) AS change_id
      FROM check_history h${indexedBy(store, 'check_history_stopped')} JOIN jobs j ON j.id=h.job_id
      JOIN jobs w ON w.project_id IS NOT DISTINCT FROM h.project_id AND w.id=CASE WHEN j.created_by='merge-queue' THEN j.metadata ->> 'blames' ELSE j.id END
      LEFT JOIN jobs r ON r.project_id IS NOT DISTINCT FROM h.project_id AND r.id=w.review_root
      WHERE h.project_id=? AND h.landed=0 AND h.test='' AND h.result='failed' AND h.at>=?
    ), changes AS (
      SELECT failed.*,ROW_NUMBER() OVER (PARTITION BY item,change_id ORDER BY at DESC,job_id DESC) AS again FROM failed
    )
    SELECT * FROM (
      SELECT item,kind,name,at,job_id,title,COUNT(*) OVER (PARTITION BY item) AS total,
      ROW_NUMBER() OVER (PARTITION BY item ORDER BY at DESC,change_id) AS place FROM changes WHERE again=1
    ) placed WHERE place<=${RUNS_KEPT} ORDER BY item,place`,
    [project, keptSince(clock.now())]
  );
  return Map.groupBy(rows, row => row.item);
}

/** Add to a test the commits on which it passed and failed, also those whose
 * runs are gone, and when that was last.
 * @param {ShownTest} shown - As the runs alone say
 * @param {Run[]} own - The runs that say how it went
 * @param {{flakes:Remembered[],now:number,tried:boolean}} memory - What is remembered of it, and whether the step has enough results
 * @returns {ShownTest} It */
function recalled(shown, own, { flakes, now, tried }) {
  const results = perCommit(own);
  const flaked = results.filter(run => run.result === 'flaky');
  // What a runner only printed proves no pass, so only what was remembered does.
  const all = [...flakes, ...(shown.seen ? [] : flaked)];
  if (!all.length) {
    return shown;
  }
  const commits = new Set(all.map(one => one.sha));
  const failed = results.filter(
    run =>
      !commits.has(run.sha) &&
      (run.result === 'failed' || (shown.seen && run.result === 'flaky'))
  ).length;
  const lately = flakes.some(one => one.at >= now - RECENT_MS);
  const flaky =
    tried && commits.size >= 2 && lately && !shown.labels.includes('flaky');
  return {
    ...shown,
    failed,
    flaky: commits.size,
    flakedAt: Math.max(...all.map(one => one.at)),
    labels: flaky ? ['flaky', ...shown.labels] : shown.labels,
  };
}

/** What is known of one test. A runner that only prints names proves a failure
 * and a long time, and never by itself that a test passed: it can have skipped
 * it.
 * @param {TestResult} test - As its newest run has it
 * @param {Run[]} own - The runs that say how it went, newest first
 * @param {{runs:Run[],seen:boolean,now:number,tried:boolean,flakes?:Remembered[]}} known - All runs that name tests in the same way, whether the step has enough results, and what is remembered of the test for who asks
 * @returns {ShownTest} It */
function shownTest({ test, name, folder }, own, known) {
  const { runs, seen, now, tried, flakes } = known;
  const { failed, flaky, longestMs } = statsOf(own);
  // Most tests never took long, and then the other runs say nothing new.
  const timed = Number(longestMs) > SLOW_TEST_MS ? testTimes(runs, test) : own;
  const limits = { now, slowMs: SLOW_TEST_MS, tried };
  const labels = labelsOf(own, limits, timed);
  const plain = { id: test, name, folder, failed, flaky, longestMs, labels };
  const shown = seen
    ? {
        ...plain,
        seen,
        failed: failed + flaky,
        flaky: 0,
        labels: labels.filter(label => label === 'slow'),
      }
    : plain;
  return flakes ? recalled(shown, own, { flakes, now, tried }) : shown;
}

/** @param {ShownTest} a - Test
 * @param {ShownTest} b - Test
 * @returns {number} The worse one first */
const byTrouble = (a, b) =>
  b.labels.length - a.labels.length ||
  b.failed + b.flaky - (a.failed + a.flaky) ||
  Number(b.longestMs) - Number(a.longestMs);

/** @param {Run[]} runs - Counted runs of a step that name tests in the same way
 * @param {{now:number,tried:boolean,seen:boolean,flakes?:Remembered[],limit:number}} step - Clock, whether the step has enough results, whether a runner only printed those names, what is remembered of tests named so, and how many to give
 * @returns {ShownTest[]} Its notable tests, the worst first and not too many */
function namedTests(runs, { flakes, limit, ...step }) {
  /** @type {Map<string,{test:TestResult,own:Run[]}>} */
  const known = new Map();
  // The newest run comes first and has the name of today.
  for (const run of runs.toReversed()) {
    for (const test of run.tests) {
      const { result, durationMs } = test;
      const { own = [] } = known.get(test.test) ?? {};
      own.push({ ...run, result, durationMs });
      known.set(test.test, { test, own });
    }
  }
  const remembered = flakes && Map.groupBy(flakes, flake => flake.test);
  for (const [test, [{ name, folder }]] of remembered ?? []) {
    if (!known.has(test)) {
      /** @type {TestResult} */
      const gone = { test, name, folder, result: 'flaky', durationMs: null };
      known.set(test, { test: gone, own: [] });
    }
  }
  const tests = Array.from(known.values(), ({ test, own }) =>
    shownTest(test, own.toReversed(), {
      runs,
      ...step,
      flakes: remembered && (remembered.get(test.test) ?? []),
    })
  );
  // Of some, only passes are left.
  return tests
    .filter(test => test.failed + test.flaky > 0 || test.longestMs !== null)
    .toSorted(byTrouble)
    .slice(0, limit);
}

/** @param {Run[]} runs - Counted runs of a step
 * @param {number} now - Clock
 * @param {Remembered[]} [flakes] - What is remembered of its tests, for who may know
 * @param {number} [limit] - Of each way to name them
 * @returns {ShownTest[]} Its notable tests, the worst first */
export function testsOf(runs, now, flakes, limit = TESTS_SHOWN) {
  const tried = enough(perCommit(runs));
  // A report and the output of a runner say different things, and each run has
  // only one of them. So they are never counted together.
  return [false, true]
    .flatMap(seen =>
      namedTests(
        runs.filter(run => Boolean(run.seen) === seen),
        {
          now,
          tried,
          seen,
          flakes: flakes?.filter(flake => flake.seen === seen),
          limit,
        }
      )
    )
    .toSorted(byTrouble);
}

/** @param {Counted} step - Its counted runs
 * @param {{satellites:Set<string>,page:string|null,jobs:Set<string>}} from - Nodes that are satellites, where GitHub shows runs, and jobs that still exist
 * @returns {ShownRun[]} The last runs, newest first, also those without a result */
const shownRuns = ({ step, runs, unclear }, { satellites, page, jobs }) =>
  [
    ...runs,
    ...unclear.map(run => ({
      ...run,
      result: /** @type {const} */ ('unclear'),
    })),
  ]
    .toSorted((a, b) => b.at - a.at)
    .slice(0, RUNS_KEPT)
    .map(({ at, branch, result, durationMs, jobId, run, node }) => ({
      at,
      branch,
      result,
      durationMs,
      jobId: jobId !== null && jobs.has(jobId) ? jobId : null,
      url: step.kind === 'github' && page ? page + run.split('.')[0] : null,
      satellite: satellites.has(node),
    }));

/** A check can hang on one branch only, or in a run that only one branch has.
 * @param {Counted} step - Its counted runs
 * @returns {Silence[]} Each branch whose newest commits all ended without a result, if they are many */
function silentOf({ runs, unclear }) {
  const branches = new Set([...runs, ...unclear].map(run => run.branch));
  return Array.from(branches, branch => {
    const last = runs.find(run => run.branch === branch)?.at ?? 0;
    const commits = unclear.filter(
      run => run.branch === branch && run.at > last
    ).length;
    return { branch: branches.size > 1 ? branch : null, commits };
  }).filter(({ commits }) => commits >= SILENT_MIN);
}

/** @param {CheckOverview} check - Check
 * @returns {number} How much there is to say about it */
const needOf = ({ labels, silent }) =>
  labels.length + Number(silent.length > 0);

/** What needs a look comes first. */
const byNeed =
  /** @type {(a:CheckOverview,b:CheckOverview)=>number} */
  (a, b) =>
    needOf(b) - needOf(a) ||
    a.kind.localeCompare(b.kind) ||
    a.name.localeCompare(b.name);

/** @param {Counted} step - Its counted runs
 * @param {number} now - Clock
 * @param {Remembered[]} [flakes] - What is remembered of its tests
 * @returns {KnownCheck} What the runs add up to */
const known = ({ step: { item, name }, runs }, now, flakes) => {
  const { flaky, medianMs } = statsOf(runs);
  return {
    id: item,
    name,
    labels: labelsOf(runs, { now, slowMs: SLOW_STEP_MS }),
    flaky,
    usualMs: medianMs,
    tests: testsOf(runs, now, flakes),
  };
};

/** @param {ServiceDeps} deps - Database
 * @param {string} project - Project id
 * @param {Counted[]} steps - Counted runs of its steps
 * @returns {Promise<Row[]>} The jobs of those runs that still exist */
async function jobsLeft({ store }, project, steps) {
  // By their ids: a join with the history can read one of the two again for
  // every row of the other, see rowsOfRun.
  const runs = steps.flatMap(step => [...step.runs, ...step.unclear]);
  const ids = [...new Set(runs.flatMap(run => run.jobId ?? []))];
  const found = [];
  // A project with many branches has more jobs than a statement takes values.
  for (let at = 0; at < ids.length; at += JOB_IDS_PER_QUERY) {
    const some = ids.slice(at, at + JOB_IDS_PER_QUERY);
    const rows = await store.all(
      `SELECT id FROM jobs WHERE project_id=? AND id IN ${sqlList(some)}`,
      [project, ...some]
    );
    found.push(...rows);
  }
  return found;
}

/** @param {Row} row - Follow-up about a test
 * @returns {Repair|undefined} What Vespiary does about it */
function repairOf({
  job_id: jobId,
  dismissed_at: at,
  dismissed_by: by,
  tries,
}) {
  if (at !== null) {
    // Only what a job had was closed by a repair.
    return by === KEEPER && jobId !== null
      ? { state: 'watching', at: Number(at) }
      : undefined;
  }
  if (jobId !== null) {
    return { state: 'running', jobId: String(jobId) };
  }
  return Number(tries) >= WORK_TRIES ? { state: 'person' } : undefined;
}

/** @param {ServiceDeps} deps - Database
 * @param {string} project - Project id
 * @returns {Promise<Map<string,Repair>>} By step and test */
async function repairsOf({ store }, project) {
  const rows = await store.all(
    'SELECT finding,job_id,dismissed_at,dismissed_by,tries FROM review_followups WHERE project_id=? AND reason=? AND duplicate=0',
    [project, LEARNED]
  );
  return new Map(
    rows.flatMap(row => {
      const { learned } = fromJson(row.finding, {});
      const repair = repairOf(row);
      return repair ? [[`${learned.item} ${learned.test}`, repair]] : [];
    })
  );
}

/** @param {KnownCheck} check - Check
 * @param {Map<string,Repair>} repairs - By step and test
 * @returns {KnownCheck} It, with what is done about its tests */
const withRepairs = (check, repairs) => ({
  ...check,
  tests: check.tests.map(test => {
    const repair = repairs.get(`${check.id} ${test.id}`);
    return repair ? { ...test, repair } : test;
  }),
});

/** One entry for each step that ran in the last 90 days, also for one that only
 * stopped work so far: the most useful check can have no failure on a branch.
 * @param {ServiceDeps} deps - Database
 * @param {Pick<Project,'id'|'source'|'sourceKind'>} project - Visible project
 * @param {{person?:boolean}} [who] - Whether a person asks: what is remembered of tests is for people only
 * @returns {Promise<CheckOverview[]>} How its checks do */
export async function overview(deps, project, { person = false } = {}) {
  const { store, clock } = deps;
  const { id } = project;
  const now = clock.now();
  const steps = await counted(deps, id);
  const stopped = await stoppedBy(deps, id);
  const nodes = await store.all("SELECT id FROM nodes WHERE role='satellite'");
  const jobs = await jobsLeft(deps, id, steps);
  const from = {
    satellites: new Set(nodes.map(node => node.id)),
    page: runsPage(project),
    jobs: new Set(jobs.map(job => job.id)),
  };
  const ran = new Set(steps.map(({ step }) => step.item));
  const flakes = await flakesOf(
    deps,
    id,
    person ? [...ran] : [],
    keptSince(now)
  );
  // No project has an empty id, so that others than people get none.
  const repairs = await repairsOf(deps, person ? id : '');
  for (const [item, [{ kind, name }]] of stopped) {
    if (!ran.has(item)) {
      steps.push({
        step: { item, kind: kindOf(kind), name },
        runs: [],
        unclear: [],
      });
    }
  }
  return steps
    .map(entry => {
      const { step, runs, unclear } = entry;
      const { passed, failed, runs: results } = statsOf(runs);
      const changes = stopped.get(step.item) ?? [];
      return {
        ...withRepairs(
          known(entry, now, person ? (flakes.get(step.item) ?? []) : undefined),
          repairs
        ),
        kind: step.kind,
        share: enough(perCommit(runs)) ? { passed, of: results } : null,
        failed,
        unclear: unclear.length,
        silent: silentOf(entry),
        stopped: Number(changes[0]?.total ?? 0),
        runs: shownRuns(entry, from),
        changes: changes.map(({ job_id: jobId, title, at }) => ({
          jobId,
          title,
          at: Number(at),
        })),
      };
    })
    .toSorted(byNeed);
}

/** Of a run, at most 20 failed tests are stored, and 200 of a job.
 * @param {Row[]} rows - Failures of one check in a job, the check itself before its tests
 * @returns {JobFailure['tests']} The tests that failed */
function failedTests(rows) {
  if (rows.some(row => row.kind === 'seen')) {
    return null;
  }
  const runs = [...Map.groupBy(rows, row => row.run).values()];
  const failed = runs.map(([step]) => num(step.failures) ?? 0);
  const named = runs.map(([, ...tests]) => tests.map(row => row.test));
  if (failed.every(count => count === 0)) {
    return null;
  }
  return failed.every((count, i) => count <= named[i].length)
    ? [...new Set(named.flat())]
    : [];
}

/** What there is to know beside the failed checks of some jobs, without what only
 * the whole list shows.
 * @param {ServiceDeps} deps - Database
 * @param {Pick<Project,'id'>} project - Visible project
 * @param {string[]} jobs - Jobs whose checks failed before a landing
 * @returns {Promise<{checks:KnownCheck[],failures:JobFailure[]}>} The checks with something to say, and all that failed in those jobs */
export async function explain(deps, { id }, jobs) {
  const { store, clock } = deps;
  const steps = await counted(deps, id);
  const checks = steps
    .map(step => known(step, clock.now()))
    .map(check => ({
      ...check,
      tests: check.tests.filter(test => test.labels.length && !test.seen),
    }))
    .filter(({ labels, tests }) => labels.length || tests.length);
  const rows = await store.all(
    `SELECT h.job_id,h.item,h.run,h.test,h.kind,h.failures
    FROM check_history p ${rowsOfRun(store)}
    WHERE p.project_id=? AND p.landed=0 AND p.test='' AND p.job_id IN ${sqlList(jobs)}
    AND h.landed=0 AND h.result='failed'
    ORDER BY h.job_id,h.item,h.run,h.test`,
    [id, ...jobs]
  );
  const failures = Array.from(
    Map.groupBy(rows, row => `${row.job_id} ${row.item}`).values(),
    own => {
      const [{ job_id: jobId, item: check }] = own;
      return { jobId, check, tests: failedTests(own) };
    }
  );
  return { checks, failures };
}
