/** How the steps of a project went. Only results of code that is on a branch
 * the project works on count (`landed`): what a job says about its own work is
 * kept apart. */

import { resolveQueue } from '#config/sections/merge-queue.mjs';
import { DAY_MS } from '#core/constants.mjs';
import { isVespiaryError } from '#core/errors.mjs';
import { bindOperations } from '#core/operations.mjs';
import { scrubError, scrubText } from '#core/scrub.mjs';
import { onOneLine, truncate } from '#core/text.mjs';
import { checkRunsSchema } from '#executor/check-report.mjs';
import { isCheckRun, isProofRun } from '#executor/integration-job.mjs';
import { num } from '#store/columns.mjs';
import { sqlList } from '#store/sql.mjs';

import { statsOf, testRuns } from './check-labels.mjs';
import {
  brokenOff,
  localItem,
  queueResults,
  resultsOf,
} from './check-results.mjs';
import { toJob } from './job-model.mjs';

/** @import { CheckRun } from '#executor/check-report.mjs' */
/** @import { Row, SqlValue } from '#store/types.d.ts' */
/** @import { Run, Stats } from './check-labels.mjs' */
/** @import { Report, StepResult, TestResult } from './check-results.mjs' */
/** @import { BoundOperations, FailureKind, Job, QueueDeps, ServiceDeps } from './types.d.ts' */
/** @typedef {{project:string,run:string,job:string|null,node:string,sha:string|null,branch:string,event:string,landed:boolean,at:number}} Source `node` is empty for GitHub, `event` for all else, `branch` for work that is on none */
/** @typedef {Pick<StepResult,'item'|'kind'|'name'> & Stats} Item */

const NAME_MAX = 300;
/** Counted runs of a step that are kept and read. */
export const RUNS_KEPT = 24;
const KEPT_MS = 90 * DAY_MS;
/** Tests of one job, whatever a node reports. */
const JOB_TESTS_MAX = 200;
/** What one cleanup pass deletes, give or take one step, and looks at. */
const PRUNE_ROWS = 10_000;
const PRUNE_STEPS = 200;

/** Rows of one statement, far below what either database can bind. */
const ROWS_MAX = 1000;

/** The first of them are the key. */
const KEY_COLUMNS = 4;
const COLUMNS = [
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

/** @param {Source} source - Where the results are from
 * @param {StepResult[]} results - One for each step
 * @returns {SqlValue[][]} Rows of the steps, then of their tests */
export function rowsOf(source, results) {
  const { project, run, job, node, sha, branch, event, landed, at } = source;
  /** @type {(step:StepResult,row:Partial<TestResult> & {failures?:number|null})=>SqlValue[]} */
  const values = (step, row) => [
    project,
    step.item,
    run,
    row.test ?? '',
    step.kind,
    displayName(row.name ?? step.name),
    displayName(row.folder ?? ''),
    job,
    node,
    sha,
    branch,
    event,
    Number(landed),
    at,
    row.durationMs ?? null,
    row.result ?? step.result,
    row.failures ?? null,
  ];
  const steps = results.map(step =>
    values(step, { durationMs: step.durationMs, failures: step.failures })
  );
  const tests = results
    .flatMap(step => step.tests.map(test => ({ step, test })))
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
  const seen = new Set();
  const unique = rows.filter(row => {
    const key = JSON.stringify(row.slice(0, KEY_COLUMNS));
    return !seen.has(key) && seen.add(key);
  });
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

/** @param {Pick<Job,'id'|'attempts'|'metadata'>} job - Its own row
 * @returns {string} One settlement. A job can fail and start again, and a
 * person who retries it sets the attempts back */
const runOf = ({ id, attempts, metadata }) =>
  `${id}.${metadata.retries ?? 0}.${attempts}`;

/** @param {QueueDeps} deps - Settings
 * @param {Job} job - Author's job
 * @returns {Promise<(run:CheckRun)=>string[]|undefined>} The step of a run,
 * among the checks of its project */
async function projectSteps(deps, { projectId }) {
  /** @type {string[][]} */
  let commands = [];
  try {
    const project = await deps.projects.get(projectId, { idOnly: true });
    const defaults = await deps.settings.get('mergeQueue');
    const policy = resolveQueue(defaults, project.providerOverrides);
    commands = [...policy.checks, ...(policy.jobChecks ?? [])];
  } catch (error) {
    // Settings nobody can read name no step, and are no fault of the job.
    if (!isVespiaryError(error)) {
      throw error;
    }
  }
  const byId = new Map(commands.map(argv => [localItem(argv), argv]));
  return ({ commandId, command }) =>
    commandId
      ? byId.get(commandId)
      : // An older node sends the text only.
        commands.find(argv => JSON.stringify(argv).slice(0, 250) === command);
}

/** @param {QueueDeps} deps - Settings
 * @param {Job} job - Author's job
 * @param {CheckRun[]} runs - Valid part of its report
 * @returns {Promise<StepResult[]>} Its failures. A pass, a flake or a slow test
 * proves nothing before the work landed, and a run of the target is only the
 * word of the job */
async function ownFailures(deps, job, runs) {
  const own = runs.filter(run => run.state !== 'target');
  if (own.every(run => run.code === 0 && run.state !== 'blocked')) {
    return [];
  }
  const steps = await projectSteps(deps, job);
  return resultsOf(own, steps).filter(step => step.result === 'failed');
}

/** @param {Job} job - Its own row, as the attempt ended
 * @param {{branch?:string,at:number}} end - Where the work is now, and when it ended
 * @returns {Source} The attempt, with the node that ran it */
const sourceOf = (job, { branch, at }) => ({
  project: job.projectId,
  run: runOf(job),
  job: job.id,
  node: job.leaseNode ?? '',
  sha: isCheckRun(job) ? job.baseRef : null,
  branch: branch ?? '',
  event: '',
  landed: branch !== undefined,
  at,
});

/** In the transaction that settles a job, keep what failed, and for the queue
 * also what is unclear: a later attempt must not hide it. Everything is checked
 * before the insert, as PostgreSQL would end the settlement with a refused one.
 * @param {QueueDeps} deps - Primary
 * @param {Row} row - Locked job
 * @param {Report & {failed?:boolean,kind?:FailureKind}} report - What the node sent, and whether and why the job did not succeed */
export async function recordFailures(deps, row, report) {
  const { evidence, runs, failed, kind } = report;
  if (!runs && evidence !== undefined && evidence !== null) {
    deps.log.warn({ jobId: row.id }, 'Could not read the results of checks');
  }
  const job = toJob(row);
  if (isProofRun(job)) {
    return;
  }
  /** @type {StepResult[]} */
  let results = [];
  if (isCheckRun(job)) {
    results = failed
      ? brokenOff(job, runs ?? [], kind)
      : queueResults(job, report, false);
  } else if (runs && !kind) {
    // A full disk or a lost machine can fail a command too.
    results = await ownFailures(deps, job, runs);
  }
  const kept = results
    .filter(({ result }) => result === 'failed' || result === 'unclear')
    .map(step => ({
      ...step,
      tests: step.tests.filter(test => test.result === 'failed'),
    }));
  const at = deps.clock.now();
  const source = sourceOf(job, { at });
  // Not every retry counts as an attempt, for example one after a lack of memory.
  const run = failed ? `${source.run}.${at}` : source.run;
  await saveResults(deps, rowsOf({ ...source, run }, kept));
}

/** A node that went away reports nothing, so its checks are unclear. This runs
 * after the leases were taken back, as the insert locks the project.
 * @param {QueueDeps} deps - Primary
 * @param {Row[]} rows - Jobs as their node held them */
export async function recordLost(deps, rows) {
  for (const row of rows) {
    try {
      const job = toJob(row);
      if (isCheckRun(job)) {
        const report = { evidence: undefined, runs: undefined, failed: true };
        await recordFailures(deps, row, report);
      }
    } catch (error) {
      const reason = scrubError(error);
      deps.log.warn({ jobId: row.id, reason }, 'Could not keep check results');
    }
  }
}

/** Count a check that the merge queue ran itself, once its commit is on the
 * branch. Losing a result must not stop the queue.
 * @param {ServiceDeps} deps - Database
 * @param {Job} job - Finished check job, as stored
 * @param {string} branch - Where the queue lands
 * @param {(string|undefined)[]} commits - Commits that are on it */
async function countLanded(deps, job, branch, commits) {
  const { baseRef, metadata, state, finishedAt } = job;
  if (
    !isCheckRun(job) ||
    isProofRun(job) ||
    state !== 'succeeded' ||
    !finishedAt ||
    !baseRef ||
    !commits.includes(baseRef)
  ) {
    return;
  }
  const { checkRuns: evidence, baseCommit: tested, mergeReport } = metadata;
  const runs = checkRunsSchema.safeParse(evidence).data;
  const report = { evidence, runs, tested, verdicts: mergeReport };
  const results = queueResults(job, report, true);
  const source = sourceOf(job, { branch, at: finishedAt });
  try {
    await saveResults(deps, rowsOf(source, results));
  } catch (error) {
    const reason = scrubError(error);
    deps.log.warn({ jobId: job.id, reason }, 'Could not keep check results');
  }
}

/** A retry forgets the checks before it, though they can be about the commit
 * that lands. Only failed and unclear steps are kept without a landing, and only
 * those of the queue have a commit.
 * @param {ServiceDeps} deps - Database
 * @param {string} project - Project id
 * @param {string[]} commits - What landed
 * @returns {Promise<string[]>} Check jobs with such a step on one of them */
async function waitingJobs({ store }, project, commits) {
  if (!commits.length) {
    return [];
  }
  const rows = await store.all(
    `SELECT DISTINCT job_id FROM check_history WHERE project_id=? AND landed=0
    AND test='' AND sha IN ${sqlList(commits)}`,
    [project, ...commits]
  );
  return rows.map(row => row.job_id);
}

/** Count what earlier attempts of those jobs left, which the job itself no
 * longer tells.
 * @param {ServiceDeps} deps - Database
 * @param {string} project - Project id
 * @param {string} branch - Where the queue lands
 * @param {string[]} commits - What landed */
async function countWaiting({ store }, project, branch, commits) {
  if (commits.length) {
    await store.run(
      `UPDATE check_history SET landed=1,branch=? WHERE project_id=? AND landed=0
      AND sha IN ${sqlList(commits)}`,
      [branch, project, ...commits]
    );
  }
}

/** @param {Row} row - Stored test
 * @returns {TestResult} It */
const toTest = row => ({
  test: row.test,
  name: row.name,
  folder: row.folder,
  result: row.result,
  durationMs: num(row.duration_ms),
});

/** Unclear ones are numbered apart, so they never take the place of a run.
 * @param {ServiceDeps} deps - Database
 * @param {string} project - Project id
 * @param {string} [item] - Only this step
 * @returns {Promise<{step:Pick<StepResult,'item'|'kind'|'name'>,runs:Run[],unclear:number}[]>}
 * The counted runs of each step, newest first, with their notable tests, and
 * how many between them are unclear, 24 at most */
async function counted({ store, clock }, project, item) {
  // SQLite keeps the order of a cross join: few runs first, then their rows.
  const rows = await store.all(
    `WITH recent AS (SELECT * FROM (
      SELECT item,run,CASE WHEN result='unclear' THEN 1 ELSE 0 END AS lost,
      ROW_NUMBER() OVER (PARTITION BY item,CASE WHEN result='unclear' THEN 1 ELSE 0 END ORDER BY at DESC,run DESC) AS place
      FROM check_history WHERE project_id=? ${item ? 'AND item=?' : ''} AND test='' AND landed=1 AND at>=?
    ) numbered WHERE place<=${RUNS_KEPT} ${item ? `ORDER BY place LIMIT ${2 * RUNS_KEPT}` : ''})
    SELECT h.* FROM recent r CROSS JOIN check_history h
    WHERE h.project_id=? AND h.item=r.item AND h.run=r.run AND h.landed=1
    ORDER BY h.item,r.lost,r.place,h.test`,
    [project, ...(item ? [item] : []), clock.now() - KEPT_MS, project]
  );
  const steps = [];
  for (const own of Map.groupBy(rows, row => row.item).values()) {
    /** @type {Run[]} */
    const runs = [];
    let unclear = 0;
    for (const row of own) {
      if (row.result === 'unclear') {
        // Older than the oldest run that is read, it is over.
        const oldest = runs.length < RUNS_KEPT ? 0 : (runs.at(-1)?.at ?? 0);
        unclear += Number(Number(row.at) >= oldest);
        continue;
      }
      if (row.test) {
        runs.at(-1)?.tests.push(toTest(row));
        continue;
      }
      runs.push({
        run: row.run,
        jobId: row.job_id,
        node: row.node,
        sha: row.sha,
        branch: row.branch,
        event: row.event,
        at: Number(row.at),
        durationMs: num(row.duration_ms),
        result: row.result,
        failures: num(row.failures),
        tests: [],
      });
    }
    const [{ item: id, kind, name }] = own;
    steps.push({ step: { item: id, kind, name }, runs, unclear });
  }
  return steps;
}

/** @param {ServiceDeps} deps - Database
 * @param {string} project - Project id
 * @param {string} item - Step
 * @returns {Promise<Run[]>} Its last counted runs, newest first */
async function runsOf(deps, project, item) {
  const [found] = await counted(deps, project, item);
  return found?.runs ?? [];
}

/** @param {ServiceDeps} deps - Database
 * @param {string} project - Project id
 * @returns {Promise<(Item & {unclear:number,tests:(Pick<TestResult,'test'|'name'|'folder'> & Stats)[]})[]>}
 * What the counted runs of each step add up to, and of each notable test in it.
 * A step with `unclear` runs may have failed in them */
async function summary(deps, project) {
  const steps = await counted(deps, project);
  return steps.map(({ step, runs, unclear }) => {
    // The newest run comes first and has the name of today.
    const tests = new Map(
      runs.toReversed().flatMap(run => run.tests.map(test => [test.test, test]))
    );
    return {
      ...step,
      ...statsOf(runs),
      unclear,
      tests: Array.from(tests.values(), ({ test, name, folder }) => ({
        test,
        name,
        folder,
        ...statsOf(testRuns(runs, test)),
      })),
    };
  });
}

/** What a check did in another repository says nothing about this one.
 * @param {Pick<ServiceDeps,'store'>} deps - Transaction that changes the project
 * @param {string} project - Project id */
export async function forgetResults({ store }, project) {
  await store.run('DELETE FROM check_history WHERE project_id=?', [project]);
}

/** Delete what is too old, and counted runs beyond those that are read. Unclear
 * ones have the same limit for themselves, and go with the runs around them.
 * Each pass does a part, the oldest and the longest lists first.
 * @param {ServiceDeps} deps - Database
 * @param {number} before - Time of the oldest result to keep
 * @returns {Promise<number>} Deleted rows */
async function prune({ store }, before) {
  const part = await store.get(
    `SELECT at FROM check_history WHERE at<? ORDER BY at LIMIT 1 OFFSET ${PRUNE_ROWS}`,
    [before]
  );
  const old = await store.run('DELETE FROM check_history WHERE at<?', [
    part ? Math.min(Number(part.at) + 1, before) : before,
  ]);
  let { changes } = old;
  const steps = await store.all(
    `SELECT project_id,item,lost FROM (
      SELECT project_id,item,CASE WHEN result='unclear' THEN 1 ELSE 0 END AS lost
      FROM check_history WHERE test='' AND landed=1
    ) steps GROUP BY project_id,item,lost HAVING COUNT(*)>${RUNS_KEPT}
    ORDER BY COUNT(*) DESC,project_id,item LIMIT ${PRUNE_STEPS}`
  );
  for (const { project_id: project, item, lost } of steps) {
    if (changes >= PRUNE_ROWS) {
      break;
    }
    const unclear = "AND result='unclear'";
    // The rows of its tests have the time and the run of their step.
    const beyond = await store.run(
      `DELETE FROM check_history WHERE project_id=? AND item=? AND landed=1 ${lost ? unclear : ''} AND (at,run)<(
        SELECT at,run FROM check_history WHERE project_id=? AND item=? AND test='' AND landed=1 ${lost ? unclear : "AND result<>'unclear'"}
        ORDER BY at DESC,run DESC LIMIT 1 OFFSET ${RUNS_KEPT - 1})`,
      [project, item, project, item]
    );
    changes += beyond.changes;
  }
  return changes;
}

/** @param {ServiceDeps} deps - Database
 * @returns {BoundOperations<{countLanded:typeof countLanded,waitingJobs:typeof waitingJobs,countWaiting:typeof countWaiting,runsOf:typeof runsOf,summary:typeof summary,prune:typeof prune}>}
 * The results of checks */
export const createCheckHistoryService = deps =>
  bindOperations(deps, {
    countLanded,
    waitingJobs,
    countWaiting,
    runsOf,
    summary,
    prune,
  });
