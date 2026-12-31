/** Which tests passed and failed on the same code, as runs that happen anyway
 * tell it. It is remembered for people to know, and nothing decides by it. A
 * test has a row of its own for each commit, so that it stays when the runs
 * behind it are gone. */

import { DAY_MS } from '#core/constants.mjs';
import { sqlList } from '#store/sql.mjs';

import { byHashJoin, indexedBy } from './check-runs.mjs';
import { toJob } from './job-model.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { StepResult, TestResult } from './check-results.mjs' */
/** @import { Job, ServiceDeps } from './types.d.ts' */
/** @typedef {{job:Job,results:StepResult[]}} Observed A finished check job, and what it says about each step */
/** @typedef {{step:StepResult,test:TestResult,job:Job}} Flake A test that is known to have passed, and the job in which it failed */
/** @typedef {{test:string,name:string,folder:string,seen:boolean,sha:string,at:number,node:string,branch:string}} Remembered */

/** Where a run id stands in the rows of a step: no run has this one. */
export const FLAKE_RUN = 'flake';
/** Rows of one project. */
export const FLAKES_KEPT = 1000;
/** Of a test that failed longer ago, nobody can tell whether it was repaired. */
export const RECENT_MS = 30 * DAY_MS;
/** Earlier jobs of one commit that a landing is compared with. */
const JOBS_COMPARED = 3;

/** @param {StepResult} step - One run of it
 * @returns {TestResult[]} Its tests that failed */
const troubled = step => step.tests.filter(test => test.result !== 'passed');

/** Whether a test that failed in one run is known to have passed in another. A
 * report says which tests passed. What a runner printed only says that both
 * runs ran tests of the same names, and which of them failed: so each failure of
 * the other run has to be named.
 * @param {StepResult} own - Run in which it failed
 * @param {StepResult} other - Another run of the same step
 * @param {TestResult} test - As the first one has it
 * @returns {boolean} Whether it passed in the other one */
function passedBy(own, other, test) {
  if (other.passed) {
    return other.passed(test.test);
  }
  const ran = own.printed?.names;
  const { printed } = other;
  if (!ran || test.shared || !printed || printed.names !== ran) {
    return false;
  }
  const failures = printed.tests.filter(one => one.result !== 'passed');
  return (
    printed.format === own.printed?.format &&
    failures.length === printed.failed + printed.flaky &&
    !failures.some(one => one.id === test.test || one.name === test.name)
  );
}

/** @param {Observed[]} observed - Jobs that ran the same code on one node
 * @returns {Flake[]} The tests that failed in one of them and passed in one, the newest failure of each */
export function flakesIn(observed) {
  const runs = observed.flatMap(({ job, results }) =>
    results.map(step => ({ job, step }))
  );
  /** @type {Map<string,Flake>} */
  const flakes = new Map();
  for (const { job, step } of runs) {
    const others = runs.filter(
      other => other.step.item === step.item && other.step !== step
    );
    for (const test of troubled(step)) {
      const key = `${step.item} ${test.test}`;
      // The runner or the node ran it again, and it passed.
      const passed =
        test.result === 'flaky' ||
        others.some(other => passedBy(step, other.step, test));
      const known = flakes.get(key);
      if (
        passed &&
        Number(job.finishedAt) > Number(known?.job.finishedAt ?? 0)
      ) {
        flakes.set(key, { step, test, job });
      }
    }
  }
  return [...flakes.values()];
}

/** The queue can build a commit again of the same work, for example after a
 * retry: other dates, so another id, but the same tree, parents and message.
 * Its check job says what it tested in one digest.
 * @param {Pick<ServiceDeps,'store'>} deps - Database, in a transaction
 * @param {Job} job - Counted check job
 * @returns {Promise<Row[]>} Ended checks of the same work that tested the same under another id, three at most */
async function rebuiltJobs(
  { store },
  { parentId, projectId, baseRef, metadata }
) {
  const content = metadata.testedContent;
  if (!parentId || typeof content !== 'string') {
    return [];
  }
  return store.all(
    `SELECT * FROM jobs WHERE parent_id=? AND project_id=? AND created_by='merge-queue'
    AND state='succeeded' AND base_ref<>? AND metadata ->> 'testedContent'=?
    ORDER BY created_at DESC,id LIMIT ${JOBS_COMPARED}`,
    [parentId, projectId, baseRef, content]
  );
}

/** The check jobs that ran the same commit on the same node, as far as they are
 * counted, and those that ran the same content under another id. A green run has
 * something to compare with of the first kind only where one was not.
 * @param {Pick<ServiceDeps,'store'>} deps - Database, in a transaction
 * @param {Job} job - Counted check job
 * @param {StepResult[]} results - What it says
 * @returns {Promise<Job[]>} The newest of them, three at most of each kind */
export async function earlierJobs(deps, job, results) {
  const { store } = deps;
  const steps = results.filter(step => step.result !== 'unclear');
  if (!steps.length) {
    return [];
  }
  const rebuilt = await rebuiltJobs(deps, job);
  const red = steps.some(step => troubled(step).length > 0);
  const rows = await store.all(
    `SELECT job_id,MAX(at) AS at FROM check_history${indexedBy(store, 'check_history_counted')}
    WHERE project_id=? AND item IN ${sqlList(steps)} AND test='' AND landed=1
    AND sha=? AND node=? AND job_id<>? AND result<>'unclear' ${red ? '' : "AND result<>'passed'"}
    GROUP BY job_id ORDER BY at DESC,job_id LIMIT ${JOBS_COMPARED}`,
    [
      job.projectId,
      ...steps.map(step => step.item),
      job.baseRef,
      job.leaseNode ?? '',
      job.id,
    ]
  );
  if (!rows.length) {
    return rebuilt.map(toJob);
  }
  const alike = await store.all(
    `SELECT * FROM jobs WHERE id IN ${sqlList(rows)}`,
    rows.map(row => row.job_id)
  );
  return [...alike, ...rebuilt].map(toJob);
}

/** Delete all but the newest rows of a project. Its steps say where to look, as
 * the rows have no index of their own.
 * @param {Pick<ServiceDeps,'store'>} deps - Database, in a transaction
 * @param {string} project - Project id */
export async function trimFlakes({ store }, project) {
  const found = await store.all(
    `SELECT DISTINCT item FROM check_history${indexedBy(store, 'check_history_counted')}
    WHERE project_id=? AND test='' AND landed=1`,
    [project]
  );
  const items = found.map(row => row.item);
  if (!items.length) {
    return;
  }
  const own = `project_id=? AND item IN ${sqlList(items)} AND run='${FLAKE_RUN}'`;
  await byHashJoin(store, () =>
    store.run(
      `DELETE FROM check_history WHERE ${own} AND (item,test) IN (
        SELECT item,test FROM check_history WHERE ${own}
        ORDER BY at DESC,item,test LIMIT 1000000 OFFSET ${FLAKES_KEPT})`,
      [project, ...items, project, ...items]
    )
  );
}

/** @param {Row} row - Stored flake, of one test on one commit
 * @returns {Remembered} It */
const toRemembered = row => ({
  test: row.test.slice(0, row.test.indexOf('.')),
  name: row.name,
  folder: row.folder,
  seen: row.kind === 'seen',
  sha: row.sha,
  at: Number(row.at),
  node: row.node,
  branch: row.branch,
});

/** @param {Pick<ServiceDeps,'store'>} deps - Database
 * @param {string} project - Project id
 * @param {string[]} items - Steps
 * @param {number} since - Time of the oldest to read
 * @returns {Promise<Map<string,Remembered[]>>} What is remembered of each step, the newest first */
export async function flakesOf({ store }, project, items, since) {
  if (!items.length) {
    return new Map();
  }
  const rows = await store.all(
    `SELECT item,test,name,folder,kind,sha,at,node,branch FROM check_history
    WHERE project_id=? AND item IN ${sqlList(items)} AND run='${FLAKE_RUN}' AND at>=?
    ORDER BY at DESC,item,test LIMIT ${FLAKES_KEPT}`,
    [project, ...items, since]
  );
  return new Map(
    Array.from(
      Map.groupBy(rows, row => row.item),
      ([item, own]) => [item, own.map(toRemembered)]
    )
  );
}
