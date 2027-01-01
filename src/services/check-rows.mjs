/** What a row of the history of checks holds, and how rows are written. */

import { scrubText } from '#core/scrub.mjs';
import { onOneLine, truncate } from '#core/text.mjs';
import { INT_MAX, sqlList } from '#store/sql.mjs';

/** @import { SqlValue } from '#store/types.d.ts' */
/** @import { StepResult, TestResult } from './check-results.mjs' */
/** @import { ServiceDeps } from './types.d.ts' */
/** @typedef {{project:string,run:string,job:string|null,node:string,sha:string|null,branch:string,event:string,landed:boolean,at:number}} Source `node` is empty for GitHub, `event` for all else, `branch` for work that is on none */

const NAME_MAX = 300;
/** Tests of one job, whatever a node reports. */
export const JOB_TESTS_MAX = 200;
/** Rows of one statement, far below what either database can bind. */
const ROWS_MAX = 1000;

/** The first of them are the key. */
export const KEY_COLUMNS = 4;
export const COLUMNS = [
  'project_id',
  'item',
  'run',
  'test',
  'kind',
  'name',
  'folder',
  'job_id',
  'node',
  'sha',
  'branch',
  'event',
  'landed',
  'at',
  'duration_ms',
  'result',
  'failures',
];

/** Names come from repositories and nodes.
 * @param {string} text - Name
 * @returns {string} It without secrets, on one line */
const displayName = text =>
  truncate(onOneLine(scrubText(text, Infinity)), NAME_MAX);

/** These rows are written while a job settles, and PostgreSQL ends that with one
 * value it cannot store. What is only good to know must not hold up a job.
 * @param {number|null|undefined} value - What a node measured
 * @param {number} max - Of the column
 * @returns {number|null} It, or nothing if it cannot be true */
const stored = (value, max) =>
  Number.isInteger(value) && Number(value) >= 0 && Number(value) <= max
    ? Number(value)
    : null;

/** @typedef {{step:StepResult,test:TestResult}} StepTest */
/** @param {Source} source - Where the results are from
 * @param {StepResult[]} results - One for each step
 * @param {StepTest[]} [passes] - Tests that passed and did not before, for which there may be no room
 * @returns {SqlValue[][]} Rows of the steps, then of their tests */
export function rowsOf(source, results, passes = []) {
  const { project, run, job, node, sha, branch, event, landed, at } = source;
  // What a runner only printed is no evidence. So the rows of such a run have a
  // kind of their own, and whoever reads them has to ask for it.
  /** @type {(step:StepResult,row:Partial<TestResult> & {failures?:number|null})=>SqlValue[]} */
  const values = (step, row) => [
    project,
    step.item,
    run,
    row.test ?? '',
    step.seen ? 'seen' : step.kind,
    displayName(row.name ?? step.name),
    displayName(row.folder ?? ''),
    job,
    node,
    sha,
    branch,
    event,
    Number(landed),
    at,
    stored(row.durationMs, Number.MAX_SAFE_INTEGER),
    row.result ?? step.result,
    stored(row.failures, INT_MAX),
  ];
  const steps = results.map(step =>
    values(step, { durationMs: step.durationMs, failures: step.failures })
  );
  const [printed, reported] = [true, false].map(seen =>
    results
      .filter(step => Boolean(step.seen) === seen)
      .flatMap(step => step.tests.map(test => ({ step, test })))
  );
  const tests = [...reported, ...passes, ...printed]
    .slice(0, JOB_TESTS_MAX)
    .map(({ step, test }) => values(step, test));
  return [...steps, ...tests];
}

/** The key makes a run seen twice one row. A result that counts never changes
 * again, and replaces what the job said before its work landed.
 * @param {Pick<ServiceDeps,'store'>} deps - Database, or a transaction
 * @param {SqlValue[][]} rows - From any number of runs */
export async function saveResults({ store }, rows) {
  // PostgreSQL refuses a statement that would write one row twice.
  const byKey = new Map();
  for (const row of rows) {
    const key = JSON.stringify(row.slice(0, KEY_COLUMNS));
    if (!byKey.has(key)) {
      byKey.set(key, row);
    }
  }
  // Two writers of the same rows in another order each hold a row that the
  // other waits for, so all write them in the order of their keys.
  const unique = [...byKey.keys()].toSorted().map(key => byKey.get(key));
  for (let start = 0; start < unique.length; start += ROWS_MAX) {
    const part = unique.slice(start, start + ROWS_MAX);
    await store.run(
      `INSERT INTO check_history(${COLUMNS.join(',')}) VALUES ${part.map(sqlList).join(',')}
      ON CONFLICT(${COLUMNS.slice(0, KEY_COLUMNS).join(',')}) DO UPDATE SET
      ${COLUMNS.slice(KEY_COLUMNS + 1)
        .map(name => `${name}=excluded.${name}`)
        .join(',')} WHERE check_history.landed<excluded.landed`,
      part.flat()
    );
  }
}
