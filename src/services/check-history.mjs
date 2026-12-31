/** How the steps of a project went. Only results of code that is on a branch
 * the project works on count (`landed`): what a job says about its own work is
 * kept apart. */

import { resolveQueue } from '#config/sections/merge-queue.mjs';
import { isVespiaryError } from '#core/errors.mjs';
import { bindOperations } from '#core/operations.mjs';
import { scrubError, scrubText } from '#core/scrub.mjs';
import { onOneLine, truncate } from '#core/text.mjs';
import { seenRunsSchema } from '#executor/check-report.mjs';
import { isCheckRun, isProofRun } from '#executor/integration-job.mjs';
import { INT_MAX, sqlList } from '#store/sql.mjs';

import { statsOf, testRuns } from './check-labels.mjs';
import {
  brokenOff,
  knownSteps,
  localItem,
  queueResults,
  resultsOf,
} from './check-results.mjs';
import { counted, indexedBy, prune } from './check-runs.mjs';
import { toJob } from './job-model.mjs';
import { getValue, setValue } from './kv.mjs';

/** @import { CheckRun } from '#executor/check-report.mjs' */
/** @import { Row, SqlValue } from '#store/types.d.ts' */
/** @import { Run, Stats } from './check-labels.mjs' */
/** @import { Report, StepResult, TestResult } from './check-results.mjs' */
/** @import { BoundOperations, FailureKind, Job, QueueDeps, ServiceDeps } from './types.d.ts' */
/** @typedef {{project:string,run:string,job:string|null,node:string,sha:string|null,branch:string,event:string,landed:boolean,at:number}} Source `node` is empty for GitHub, `event` for all else, `branch` for work that is on none */
/** @typedef {Pick<StepResult,'item'|'kind'|'name'> & Stats} Item */

const NAME_MAX = 300;
/** When a project got another repository, by project. */
const MOVED = 'checks.moved';
/** Tests of one job, whatever a node reports. */
const JOB_TESTS_MAX = 200;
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

/** A test that failed or was slow needs its passes too: without them nobody can
 * tell a run in which it passed from one that skipped it.
 * @param {Pick<ServiceDeps,'store'>} deps - Database, in a transaction
 * @param {string} project - Project id
 * @param {StepResult[]} results - What lands
 * @returns {Promise<StepTest[]>} The tests with a row on a branch that passed in it, as far as a report says so */
async function passesOf({ store }, project, results) {
  const steps = new Map(
    results.filter(step => step.passed).map(step => [step.item, step])
  );
  if (!steps.size) {
    return [];
  }
  const items = [...steps.keys()];
  const rows = await store.all(
    `SELECT h.item,h.test,MAX(h.name) AS name,MAX(h.folder) AS folder
    FROM check_history s${indexedBy(store, 'check_history_counted')} CROSS JOIN check_history h
    WHERE s.project_id=? AND s.item IN ${sqlList(items)} AND s.test='' AND s.landed=1
    AND h.project_id=s.project_id AND h.item=s.item AND h.run=s.run AND h.test<>'' AND h.landed=1
    AND h.kind<>'seen' AND (h.result<>'passed' OR h.duration_ms IS NOT NULL)
    GROUP BY h.item,h.test ORDER BY MAX(h.at) DESC,h.item,h.test`,
    [project, ...items]
  );
  return rows.flatMap(({ item, test, name, folder }) => {
    const step = steps.get(item);
    if (!step?.passed?.(test) || step.tests.some(own => own.test === test)) {
      return [];
    }
    /** @type {TestResult} */
    const passed = { test, name, folder, result: 'passed', durationMs: null };
    return [{ step, test: passed }];
  });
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
  // What fails on the target too was not stopped by the step.
  const own = runs.filter(
    run => run.state !== 'target' && run.state !== 'inherited'
  );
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

/** The lock makes a change of the repository wait, which then deletes what is
 * written here, or lets this one see it.
 * @param {Pick<ServiceDeps,'store'|'secrets'|'clock'>} deps - Database, in a transaction where the job settles
 * @param {Pick<Job,'projectId'|'createdAt'>} job - Any job
 * @returns {Promise<boolean>} Whether its project got another repository since */
async function isOfOldRepository(deps, { projectId, createdAt }) {
  const { store } = deps;
  const lock = store.driver === 'postgres' ? ' FOR SHARE' : '';
  await store.get(`SELECT id FROM projects WHERE id=?${lock}`, [projectId]);
  const moved = await getValue(
    /** @type {ServiceDeps} */ (deps),
    MOVED,
    projectId
  );
  return moved !== undefined && createdAt <= moved;
}

/** In the transaction that settles a job, keep what failed, and for the queue
 * also what is unclear: a later attempt must not hide it. Everything is checked
 * before the insert, as PostgreSQL would end the settlement with a refused one.
 * @param {QueueDeps} deps - Primary
 * @param {Row} row - Locked job
 * @param {Report & {failed?:boolean,kind?:FailureKind}} report - What the node sent, and whether and why the job did not succeed */
export async function recordFailures(deps, row, report) {
  const { evidence, failed, kind } = report;
  // Those who decide read the runs without what was only seen.
  const runs = report.runs && seenRunsSchema.safeParse(evidence).data;
  if (!runs && evidence !== undefined && evidence !== null) {
    deps.log.warn({ jobId: row.id }, 'Could not read the results of checks');
  }
  const job = toJob(row);
  if (isProofRun(job)) {
    return;
  }
  /** @type {StepResult[]} */
  let results = [];
  /** @type {Set<string>} */
  let known = new Set();
  if (isCheckRun(job)) {
    known = knownSteps(job, runs);
    results = failed
      ? brokenOff(job, runs ?? [], kind)
      : queueResults(job, { ...report, runs }, false);
  } else if (runs && !kind) {
    // A full disk or a lost machine can fail a command too.
    results = await ownFailures(deps, job, runs);
  }
  const kept = results
    .filter(
      ({ item, result }) =>
        result === 'unclear' || (result === 'failed' && !known.has(item))
    )
    .map(step => ({
      ...step,
      tests: step.tests.filter(test => test.result === 'failed'),
    }));
  if (!kept.length) {
    return;
  }
  const old = await isOfOldRepository(deps, job);
  if (old) {
    return;
  }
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
        await deps.tx.run(() => recordFailures(deps, row, report));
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
  const runs = seenRunsSchema.safeParse(evidence).data;
  const report = { evidence, runs, tested, verdicts: mergeReport };
  const results = queueResults(job, report, true);
  const source = sourceOf(job, { branch, at: finishedAt });
  try {
    await deps.tx.run(async () => {
      const old = await isOfOldRepository(deps, job);
      if (!old) {
        const passes = await passesOf(deps, job.projectId, results);
        await saveResults(deps, rowsOf(source, results, passes));
      }
    });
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

/** @param {ServiceDeps} deps - Database
 * @param {string} project - Project id
 * @param {string} item - Step
 * @returns {Promise<Run[]>} Its counted runs that are kept, newest first */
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
      unclear: unclear.length,
      tests: Array.from(tests.values(), ({ test, name, folder }) => ({
        test,
        name,
        folder,
        ...statsOf(testRuns(runs, test)),
      })),
    };
  });
}

/** What a check did in another repository says nothing about this one, also if it
 * ends later.
 * @param {ServiceDeps} deps - Transaction that changes the project
 * @param {string} project - Project id */
export async function forgetResults(deps, project) {
  const { store, clock } = deps;
  await store.run('DELETE FROM check_history WHERE project_id=?', [project]);
  await setValue(deps, { namespace: MOVED, key: project, value: clock.now() });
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
