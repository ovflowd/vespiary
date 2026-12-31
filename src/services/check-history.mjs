/** How the steps of a project went. Only results of code that is on a branch
 * the project works on count (`landed`): what a job says about its own work is
 * kept apart. */

import { resolveQueue } from '#config/sections/merge-queue.mjs';
import { isVespiaryError } from '#core/errors.mjs';
import { bindOperations } from '#core/operations.mjs';
import { scrubError } from '#core/scrub.mjs';
import { seenRunsSchema } from '#executor/check-report.mjs';
import { isCheckRun, isProofRun } from '#executor/integration-job.mjs';
import { sqlList } from '#store/sql.mjs';

import {
  earlierJobs,
  FLAKE_RUN,
  flakesIn,
  trimFlakes,
} from './check-flakes.mjs';
import { statsOf, testRuns } from './check-labels.mjs';
import {
  followPlans,
  forgetPlans,
  notePlan,
  planFacts,
  planLanded,
  planRan,
  trustedNodes,
} from './check-plan-records.mjs';
import { settlePlans, silentChecks } from './check-plan-verdicts.mjs';
import {
  brokenOff,
  knownSteps,
  localItem,
  queueResults,
  resultsOf,
} from './check-results.mjs';
import {
  COLUMNS,
  JOB_TESTS_MAX,
  KEY_COLUMNS,
  rowsOf,
  saveResults,
} from './check-rows.mjs';
import { counted, indexedBy, prune, rowsOfRun } from './check-runs.mjs';
import { toJob } from './job-model.mjs';
import { getValue, setValue } from './kv.mjs';

/** @import { CheckRun } from '#executor/check-report.mjs' */
/** @import { Row, SqlValue } from '#store/types.d.ts' */
/** @import { Run, Stats } from './check-labels.mjs' */
/** @import { Report, StepResult, TestResult } from './check-results.mjs' */
/** @import { BoundOperations, FailureKind, Job, QueueDeps, ServiceDeps } from './types.d.ts' */
/** @import { Source, StepTest } from './check-rows.mjs' */
/** @typedef {Pick<StepResult,'item'|'kind'|'name'> & Stats} Item */

/** When a project got another repository, by project. */
const MOVED = 'checks.moved';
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
    FROM check_history p${indexedBy(store, 'check_history_counted')} ${rowsOfRun(store)}
    WHERE p.project_id=? AND p.item IN ${sqlList(items)} AND p.test='' AND p.landed=1
    AND h.test<>'' AND h.landed=1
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

/** @param {Job} job - Finished check job
 * @returns {StepResult[]} What it says about a commit that is on a branch */
function landedResults(job) {
  const { checkRuns: evidence, baseCommit: tested, mergeReport } = job.metadata;
  const runs = seenRunsSchema.safeParse(evidence).data;
  const report = { evidence, runs, tested, verdicts: mergeReport };
  return queueResults(job, report, true);
}

/** @param {SqlValue[]} row - To be written
 * @returns {string} Its key */
const byKey = row => JSON.stringify(row.slice(0, KEY_COLUMNS));

/** Keep which tests passed and failed on this commit, as this job and earlier
 * ones of it tell together.
 * @param {ServiceDeps} deps - Database
 * @param {Job} job - Check job whose commit is on the branch
 * @param {string} branch - Where the queue lands
 * @param {StepResult[]} results - What it says */
async function rememberFlakes(deps, job, branch, results) {
  await deps.tx.run(async () => {
    const old = await isOfOldRepository(deps, job);
    if (old) {
      return;
    }
    const observed = [{ job, results }];
    const found = await earlierJobs(deps, job, results);
    for (const earlier of found) {
      const stale = await isOfOldRepository(deps, earlier);
      // Its rows can be of an attempt before, which ran on another node.
      const here = earlier.leaseNode === job.leaseNode;
      if (!stale && here && isCounted(earlier, earlier.baseRef)) {
        observed.push({ job: earlier, results: landedResults(earlier) });
      }
    }
    const flakes = flakesIn(observed).slice(0, JOB_TESTS_MAX);
    const rows = flakes.flatMap(({ step, test, job: failed }) => {
      const source = {
        ...sourceOf(failed, { branch, at: Number(failed.finishedAt) }),
        run: FLAKE_RUN,
        sha: job.baseRef,
      };
      /** @type {TestResult} */
      const row = {
        ...test,
        test: `${test.test}.${job.baseRef}`,
        result: 'flaky',
        durationMs: null,
      };
      return rowsOf(source, [], [{ step, test: row }]);
    });
    if (!rows.length) {
      return;
    }
    // A later failure on the same commit moves the date.
    const at = COLUMNS.indexOf('at');
    // In the order of the keys, as the rows are written: two landings of one
    // commit would else wait for each other.
    for (const row of rows.toSorted((a, b) => (byKey(a) < byKey(b) ? -1 : 1))) {
      await deps.store.run(
        // With no usable statistics, `at<?` can make PostgreSQL go through the
        // index on `at` for each row.
        'DELETE FROM check_history WHERE project_id=? AND item=? AND run=? AND test=? AND at+0<?',
        [...row.slice(0, KEY_COLUMNS), row[at]]
      );
    }
    await saveResults(deps, rows);
    await trimFlakes(deps, job.projectId);
  });
}

/** @param {Job} job - As stored
 * @param {string|null|undefined} commit - That is on the branch
 * @returns {boolean} Whether it is a check job of the queue that ran it to its end */
const isCounted = (job, commit) => {
  const { baseRef, state, finishedAt } = job;
  return (
    isCheckRun(job) &&
    !isProofRun(job) &&
    state === 'succeeded' &&
    Boolean(finishedAt) &&
    Boolean(baseRef) &&
    baseRef === commit
  );
};

/** Count a check that the merge queue ran itself, once its commit is on the
 * branch. Losing a result must not stop the queue.
 * @param {ServiceDeps} deps - Database
 * @param {Job} job - Finished check job, as stored
 * @param {string} branch - Where the queue lands
 * @param {(string|undefined)[]} commits - Commits that are on it */
async function countLanded(deps, job, branch, commits) {
  const { baseRef, finishedAt } = job;
  if (!isCounted(job, baseRef) || !commits.includes(String(baseRef))) {
    return;
  }
  const results = landedResults(job);
  const source = sourceOf(job, { branch, at: Number(finishedAt) });
  try {
    await deps.tx.run(async () => {
      const old = await isOfOldRepository(deps, job);
      if (!old) {
        const passes = await passesOf(deps, job.projectId, results);
        await saveResults(deps, rowsOf(source, results, passes));
      }
    });
    // On its own, so that it can lose no result.
    await rememberFlakes(deps, job, branch, results);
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
  await forgetPlans(deps, project);
}

/** @param {ServiceDeps} deps - Database
 * @returns {BoundOperations<{countLanded:typeof countLanded,waitingJobs:typeof waitingJobs,countWaiting:typeof countWaiting,runsOf:typeof runsOf,summary:typeof summary,prune:typeof prune,planFacts:typeof planFacts,notePlan:typeof notePlan,planLanded:typeof planLanded,settlePlans:typeof settlePlans,planRan:typeof planRan,silentChecks:typeof silentChecks,followPlans:typeof followPlans,trustedNodes:typeof trustedNodes}>}
 * The results of checks */
export const createCheckHistoryService = deps =>
  bindOperations(deps, {
    countLanded,
    waitingJobs,
    countWaiting,
    runsOf,
    summary,
    prune,
    planFacts,
    notePlan,
    planLanded,
    settlePlans,
    planRan,
    silentChecks,
    followPlans,
    trustedNodes,
  });
