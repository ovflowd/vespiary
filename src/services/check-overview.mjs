/** What people see of the checks of a project. */

import { parseRemote, repoWebUrl } from '#git/remote.mjs';
import { num } from '#store/columns.mjs';
import { sqlList } from '#store/sql.mjs';

import {
  enough,
  labelsOf,
  perCommit,
  statsOf,
  testRuns,
  testTimes,
} from './check-labels.mjs';
import { counted, KEPT_MS, RUNS_KEPT } from './check-runs.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { Label, Run, Stats } from './check-labels.mjs' */
/** @import { Project, ServiceDeps } from './types.d.ts' */
/** @import { Result, StepResult, TestResult } from './check-results.mjs' */
/** @import { Counted } from './check-runs.mjs' */
/** @typedef {{at:number,branch:string,result:Result|'unclear',durationMs:number|null,jobId:string|null,url:string|null,satellite:boolean}} ShownRun `satellite` says that nobody but such a node saw the result */
/** @typedef {{jobId:string,title:string,at:number}} StoppedChange */
/** @typedef {Pick<TestResult,'name'|'folder'> & Pick<Stats,'failed'|'flaky'|'longestMs'> & {id:string,labels:Label[]}} ShownTest */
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
/** Tests shown of one step, the ones with a label first. */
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
  const rows = await store.all(
    `WITH failed AS (
      SELECT h.item,h.kind,h.name,h.at,COALESCE(r.id,w.id) AS job_id,COALESCE(r.title,w.title) AS title,
      COALESCE(w.review_root,w.id) AS change_id
      FROM check_history h JOIN jobs j ON j.id=h.job_id
      JOIN jobs w ON w.project_id=h.project_id AND w.id=CASE WHEN j.created_by='merge-queue' THEN j.metadata ->> 'blames' ELSE j.id END
      LEFT JOIN jobs r ON r.project_id=h.project_id AND r.id=w.review_root
      WHERE h.project_id=? AND h.landed=0 AND h.test='' AND h.result='failed' AND h.at>=?
    ), changes AS (
      SELECT failed.*,ROW_NUMBER() OVER (PARTITION BY item,change_id ORDER BY at DESC,job_id DESC) AS again FROM failed
    )
    SELECT * FROM (
      SELECT item,kind,name,at,job_id,title,COUNT(*) OVER (PARTITION BY item) AS total,
      ROW_NUMBER() OVER (PARTITION BY item ORDER BY at DESC,change_id) AS place FROM changes WHERE again=1
    ) placed WHERE place<=${RUNS_KEPT} ORDER BY item,place`,
    [project, clock.now() - KEPT_MS]
  );
  return Map.groupBy(rows, row => row.item);
}

/** @param {Run[]} runs - Counted runs of a step
 * @param {number} now - Clock
 * @returns {ShownTest[]} Its notable tests, the worst first */
function testsOf(runs, now) {
  const tried = enough(perCommit(runs));
  // The newest run comes first and has the name of today.
  const known = new Map(
    runs.toReversed().flatMap(run => run.tests.map(test => [test.test, test]))
  );
  const tests = Array.from(known.values(), ({ test, name, folder }) => {
    const own = testRuns(runs, test);
    const { failed, flaky, longestMs } = statsOf(own);
    const limits = { now, slowMs: SLOW_TEST_MS, tried };
    const labels = labelsOf(own, limits, testTimes(runs, test));
    return { id: test, name, folder, labels, failed, flaky, longestMs };
  });
  // Of some, only passes are left.
  return tests
    .filter(test => test.failed + test.flaky > 0 || test.longestMs !== null)
    .toSorted(
      (a, b) =>
        b.labels.length - a.labels.length ||
        b.failed + b.flaky - (a.failed + a.flaky) ||
        Number(b.longestMs) - Number(a.longestMs)
    )
    .slice(0, TESTS_SHOWN);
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
 * @returns {KnownCheck} What the runs add up to */
const known = ({ step: { item, name }, runs }, now) => {
  const { flaky, medianMs } = statsOf(runs);
  return {
    id: item,
    name,
    labels: labelsOf(runs, { now, slowMs: SLOW_STEP_MS }),
    flaky,
    usualMs: medianMs,
    tests: testsOf(runs, now),
  };
};

/** One entry for each step that ran in the last 90 days, also for one that only
 * stopped work so far: the most useful check can have no failure on a branch.
 * @param {ServiceDeps} deps - Database
 * @param {Pick<Project,'id'|'source'|'sourceKind'>} project - Visible project
 * @returns {Promise<CheckOverview[]>} How its checks do */
export async function overview(deps, project) {
  const { store, clock } = deps;
  const { id } = project;
  const now = clock.now();
  const steps = await counted(deps, id);
  const stopped = await stoppedBy(deps, id);
  const nodes = await store.all("SELECT id FROM nodes WHERE role='satellite'");
  const jobs = await store.all(
    `SELECT id FROM jobs WHERE project_id=? AND id IN (
      SELECT job_id FROM check_history WHERE project_id=? AND test='' AND landed=1)`,
    [id, id]
  );
  const from = {
    satellites: new Set(nodes.map(node => node.id)),
    page: runsPage(project),
    jobs: new Set(jobs.map(job => job.id)),
  };
  const ran = new Set(steps.map(({ step }) => step.item));
  for (const [item, [{ kind, name }]] of stopped) {
    if (!ran.has(item)) {
      steps.push({ step: { item, kind, name }, runs: [], unclear: [] });
    }
  }
  return steps
    .map(entry => {
      const { step, runs, unclear } = entry;
      const { passed, failed, runs: results } = statsOf(runs);
      const changes = stopped.get(step.item) ?? [];
      return {
        ...known(entry, now),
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
function namedTests(rows) {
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
      tests: check.tests.filter(test => test.labels.length),
    }))
    .filter(({ labels, tests }) => labels.length || tests.length);
  const rows = await store.all(
    `SELECT job_id,item,run,test,failures FROM check_history
    WHERE project_id=? AND landed=0 AND result='failed' AND job_id IN ${sqlList(jobs)}
    ORDER BY job_id,item,run,test`,
    [id, ...jobs]
  );
  const failures = Array.from(
    Map.groupBy(rows, row => `${row.job_id} ${row.item}`).values(),
    own => {
      const [{ job_id: jobId, item: check }] = own;
      return { jobId, check, tests: namedTests(own) };
    }
  );
  return { checks, failures };
}
