import { stepConfig } from '#services/ci.mjs';

import { qualifiedBranchName } from '../branches/work-target.mjs';
import { policyFor } from '../queue/policy.mjs';
import { Limited, reasonOf } from './client.mjs';
import { Unread } from './github.mjs';
import { runResults } from './step-history.mjs';
import { stepReaders } from './step-reads.mjs';

/** @import { Project } from '#services/types.d.ts' */
/** @import { Cause, CiHost, Context, RunResult, StepFailure, StepHost, StepRecord, StepRun } from './types.d.ts' */
/** @typedef {{closed:string[],failed:StepFailure[]}} Changes */
/** @typedef {{name:string,failing:boolean,id:number|null,ran:boolean}} Step */
/** @typedef {(error:unknown)=>void} Report */
/** @typedef {{host:StepHost,branch:string,tip?:string,onBranch:Map<string,boolean>}} Look */

/** How many newer runs can prove that a late failure is old news. A rerun of an
 * old run would otherwise read all that came after it. */
const NEWER_RUNS = 5;

/** GitHub will say the same again, so waiting for a better answer is pointless.
 * @param {unknown} error - Failed read
 * @returns {boolean} Whether to go on without that part */
const lasting = error =>
  error instanceof Unread &&
  (error.denied || /^HTTP 4\d\d/.test(reasonOf(error.cause)));

/** @template T
 * @param {() => Promise<T>} read - Request
 * @param {T} fallback - What a lasting refusal means
 * @returns {Promise<T>} Its answer */
export async function readOr(read, fallback) {
  try {
    const answer = await read();
    return answer;
  } catch (error) {
    if (lasting(error)) {
      return fallback;
    }
    throw error;
  }
}

/** @param {StepRun} run - Finished run
 * @returns {string} A rerun is worth another look */
const markOf = ({ id, attempt }) => `${id}.${attempt}`;

/** @param {Look} look - Watched branch
 * @param {string} sha - Commit of a run
 * @returns {Promise<boolean>} Whether a force push left it there */
async function isOnBranch({ host, branch, tip, onBranch }, sha) {
  if (sha === tip) {
    return true;
  }
  const known = onBranch.get(sha);
  if (known !== undefined) {
    return known;
  }
  const found = await readOr(() => host.contains(branch, sha), false);
  onBranch.set(sha, found);
  return found;
}

/** @param {StepHost} host - Read-only adapter
 * @param {StepRun} run - Finished run
 * @returns {Promise<Step[]>} The steps it gives a verdict on. The one without a
 * name is the run itself, for a failure that no job explains */
async function stepsOf(host, run) {
  const jobs = await host.jobs(run);
  const whole = { name: '', failing: run.failing, id: null, ran: true };
  if (!run.failing) {
    // A job that may fail is not red in a run that passed.
    return [...jobs.map(job => ({ ...job, failing: false })), whole];
  }
  const failing = jobs.filter(job => job.failing);
  const names = new Set(failing.map(job => job.name));
  const passing = jobs.filter(job => !names.has(job.name));
  return [...failing, ...passing, ...(failing.length ? [] : [whole])];
}

/** @param {Look} look - Watched branch
 * @param {StepRun[]} runs - Of one workflow, newest first
 * @param {{fresh:StepRun[],open:StepRecord[]}} known - Runs not looked at and open records
 * @returns {Promise<Map<string,Step & {run:StepRun}>>} The newest verdict on each step */
async function verdictsOf(look, runs, { fresh, open }) {
  /** @type {Map<string,Step & {run:StepRun}>} */
  const verdicts = new Map();
  const unread = new Set(runs);
  /** @param {StepRun} run - Finished run */
  const read = async run => {
    unread.delete(run);
    const here = await isOnBranch(look, run.sha);
    if (!here) {
      return;
    }
    const steps = await stepsOf(look.host, run);
    for (const step of steps) {
      const known = verdicts.get(step.name);
      if (!known || known.run.id < run.id) {
        verdicts.set(step.name, { ...step, run });
      }
    }
  };
  for (const run of fresh) {
    if (run.failing || open.length > 0) {
      await read(run);
    }
  }
  // A failure can be older than a pass, seen before or new as well.
  for (const run of [...unread].slice(0, NEWER_RUNS)) {
    const late = [...verdicts].some(
      ([job, verdict]) =>
        verdict.failing &&
        verdict.run.id < run.id &&
        !open.some(record => record.job === job)
    );
    if (!late) {
      break;
    }
    await read(run);
  }
  return verdicts;
}

/** @param {StepHost} host - Read-only adapter
 * @param {Step} step - Failed step
 * @returns {Promise<Cause>} What GitHub says about it */
async function causeOf(host, { id, ran }) {
  if (id === null) {
    return 'unknown';
  }
  const cause = await readOr(() => host.cause({ id, ran }), 'unknown');
  return cause;
}

/** @param {StepHost} host - Read-only adapter
 * @param {StepRun} run - Failed run
 * @param {StepFailure[]} known - Red steps of its workflow, which have the name
 * @returns {Promise<string>} What people call the workflow */
async function nameOf(host, run, [record]) {
  if (record) {
    return record.workflow;
  }
  const name = await readOr(() => host.workflow(run), run.file);
  return name;
}

/** @param {StepRun} run - Newest run of the step
 * @param {StepRecord|undefined} record - Its open record
 * @returns {boolean} Whether the run says more than the record */
const isNews = (run, record) =>
  !record ||
  run.id > record.runId ||
  (run.id === record.runId && run.attempt > record.attempt);

/** @param {Look} look - Watched branch
 * @param {StepRun[]} runs - Of one workflow, newest first
 * @param {{fresh:StepRun[],open:StepRecord[]}} known - Runs not looked at and open records
 * @param {Report} report - Say what could not be read
 * @returns {Promise<Changes & {unfinished:StepRun[]}>} What changes, and the runs to look at again */
async function changesOf(look, runs, known, report) {
  const { host, branch } = look;
  /** @type {Changes & {unfinished:StepRun[]}} */
  const found = { closed: [], failed: [], unfinished: [] };
  let verdicts;
  try {
    verdicts = await verdictsOf(look, runs, known);
  } catch (error) {
    // Without all of its runs, an old failure could pass for the newest.
    report(error);
    return { ...found, unfinished: known.fresh };
  }
  for (const [job, step] of verdicts) {
    const { failing, id, run } = step;
    const record = known.open.find(old => old.job === job);
    if (!isNews(run, record)) {
      continue;
    }
    if (!failing) {
      if (record) {
        found.closed.push(record.id);
      }
      continue;
    }
    try {
      const names = [...known.open, ...found.failed];
      const workflow = await nameOf(host, run, names);
      const cause = await causeOf(host, step);
      found.failed.push({
        branch,
        workflowId: run.workflowId,
        workflow,
        job,
        sha: run.sha,
        url: id === null ? run.url : `${run.url}/job/${id}`,
        runId: run.id,
        attempt: run.attempt,
        jobId: id,
        cause,
      });
    } catch (error) {
      report(error);
      found.unfinished.push(run);
    }
  }
  return found;
}

/** @param {Context} ctx - Daemon
 * @param {Project} project - Watched project
 * @returns {Promise<string[]>} Branches its merge queue lands on */
async function queueBranches(ctx, project) {
  if (!project.pushBranches) {
    return [];
  }
  const policy = await policyFor(ctx, project);
  return policy.enabled ? policy.bases.map(qualifiedBranchName) : [];
}

/** @param {Look} look - Watched branch
 * @param {{workflows:string[],seen?:string[],open:StepRecord[]}} known - Selection, runs looked at and open records
 * @param {Report} report - Say what could not be read
 * @returns {Promise<Changes & {seen?:string[],results:RunResult[]}>} What changes, the runs looked at now and how their jobs went */
async function readBranch(look, { workflows, seen, open }, report) {
  /** @type {Changes} */
  const changes = { closed: [], failed: [] };
  /** @type {RunResult[]} */
  const results = [];
  let runs;
  try {
    runs = await look.host.finished(look.branch, workflows);
  } catch (error) {
    report(error);
    return { ...changes, seen, results };
  }
  const marks = new Set(runs.map(markOf));
  /** @param {StepRun} run - Finished run
   * @returns {ReturnType<StepHost['jobs']>} Its jobs, if it counts */
  const read = async run => {
    const here = await isOnBranch(look, run.sha);
    return here ? readOr(() => look.host.jobs(run), []) : [];
  };
  for (const [id, group] of Map.groupBy(runs, r => r.workflowId)) {
    // Old failures are history on the first look.
    const fresh = seen
      ? group.filter(run => !seen.includes(markOf(run)))
      : group.slice(0, 1);
    const known = { fresh, open: open.filter(r => r.workflowId === id) };
    const found = await changesOf(look, group, known, report);
    changes.closed.push(...found.closed);
    changes.failed.push(...found.failed);
    const again = new Set(found.unfinished);
    const own = fresh.filter(run => !again.has(run));
    const red = [...known.open, ...found.failed];
    const history = await runResults(read, own, red, report);
    for (const result of history.results) {
      results.push({ ...result, branch: look.branch });
    }
    for (const run of [...again, ...history.unfinished]) {
      marks.delete(markOf(run));
    }
  }
  return { ...changes, seen: [...marks], results };
}

/** The records and the history read the same jobs, so each run is asked for once.
 * @param {StepHost} host - Read-only adapter
 * @returns {StepHost} It, for one pass */
function readingOnce(host) {
  /** @type {Map<number,ReturnType<StepHost['jobs']>>} */
  const asked = new Map();
  return {
    ...host,
    /** @param {StepRun} run - Finished run
     * @returns {ReturnType<StepHost['jobs']>} Its jobs */
    jobs: run => {
      const jobs = asked.get(run.id) ?? host.jobs(run);
      asked.set(run.id, jobs);
      return jobs;
    },
  };
}

/** Open and close the records of red steps on every branch work lands on, and
 * keep how each step went.
 * @param {Context} ctx - Daemon
 * @param {Project} project - Watched project
 * @param {{host:CiHost,tip:{sha:string,branch:string},workflows:string[]}} options - Read-only adapter, default branch and selection
 * @param {Report} report - Say what could not be read
 * @returns {Promise<boolean>} Whether a record changed */
export async function watchSteps(ctx, project, options, report) {
  const { tip, workflows } = options;
  const host = readingOnce(stepReaders(options.host));
  const { ci } = ctx.services;
  const scope = { project: project.id, config: stepConfig(project) };
  const before = await ci.readSteps(scope);
  const main = qualifiedBranchName(tip.branch);
  const others = await queueBranches(ctx, project);
  /** @type {Record<string,string[]>} */
  const branches = {};
  /** @type {Changes} */
  const changes = { closed: [], failed: [] };
  /** @type {RunResult[]} */
  const results = [];
  /** @type {Limited[]} */
  const limits = [];
  /** Every read after a rate limit fails without a request, so the pass ends by
   * itself and keeps what it has.
   * @param {unknown} error - Failed read */
  const failed = error => {
    if (error instanceof Limited) {
      limits.push(error);
    } else {
      report(error);
    }
  };
  for (const branch of new Set([main, ...others])) {
    const look = {
      host,
      branch,
      tip: branch === main ? tip.sha : undefined,
      onBranch: new Map(),
    };
    const known = {
      workflows,
      seen: before.branches[branch],
      open: before.open.filter(record => record.branch === branch),
    };
    const found = await readBranch(look, known, failed);
    if (found.seen) {
      branches[branch] = found.seen;
    }
    changes.closed.push(...found.closed);
    changes.failed.push(...found.failed);
    results.push(...found.results);
  }
  const { source } = project;
  await ci.saveSteps(scope, before, { branches, changes, results, source });
  if (limits.length > 0) {
    throw limits[0];
  }
  return changes.closed.length + changes.failed.length > 0;
}
