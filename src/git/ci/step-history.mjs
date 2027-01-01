import { githubItem, worstOf } from '#services/check-results.mjs';
import { RUNS_KEPT } from '#services/check-runs.mjs';

import { Limited } from './client.mjs';

/** @import { StepResult } from '#services/check-results.mjs' */
/** @typedef {Omit<RunResult,'branch'>} Result */
/** @import { RunResult, StepFailure, StepJob, StepRun } from './types.d.ts' */

/** A rerun of some jobs lists the others again, with new ids and their old
 * start, so the start tells the runs of a job apart.
 * @param {StepRun} finished - Finished run
 * @param {StepJob[]} jobs - Its jobs
 * @returns {Result[]} One result for each name */
function resultsOf(finished, jobs) {
  const { id, sha, file, workflowId, failing, event, created } = finished;
  const all = jobs.flatMap(({ name, result, start, end }) => {
    // A job that may fail is not red in a run that passed, and not green.
    const allowed = result !== 'passed' && !failing;
    if (!result || allowed || start === null || end === null) {
      return [];
    }
    /** @type {StepResult} */
    const step = {
      item: githubItem(workflowId, name),
      kind: 'github',
      name: `${file} / ${name}`,
      result,
      durationMs: result === 'unclear' ? null : Math.max(0, end - start),
      failures: null,
      tests: [],
    };
    // Somebody can run an old commit again, which makes it no newer one.
    return [{ run: `${id}.${start}`, sha, event, at: created ?? end, step }];
  });
  const kept = new Set(worstOf(all.map(({ step }) => step)));
  return all.filter(({ step }) => kept.has(step));
}

/** The results and times of the jobs in new runs, of green ones too. A run that
 * cannot be read is one result less. Only after a rate limit is it looked at
 * again: as a new run it would hold back the records of red steps.
 * @param {(run:StepRun)=>Promise<StepJob[]>} read - Jobs of a run on the branch
 * @param {StepRun[]} fresh - New runs of one workflow, newest first
 * @param {Pick<StepFailure,'cause'|'jobId'>[]} red - What is known about red steps
 * @param {(error:unknown)=>void} report - Say what could not be read
 * @returns {Promise<{results:Result[],unfinished:StepRun[]}>} What to keep, and the runs to look at again */
export async function runResults(read, fresh, red, report) {
  const causes = new Map(red.map(step => [step.jobId, step.cause]));
  /** @type {Result[]} */
  const results = [];
  /** @type {StepRun[]} */
  const unfinished = [];
  // More passes of a step are not kept. Red runs are never left out, however
  // many green ones somebody starts: GitHub's list ends after 100 runs.
  const green = new Set(fresh.filter(run => !run.failing).slice(0, RUNS_KEPT));
  for (const run of fresh.filter(one => one.failing || green.has(one))) {
    try {
      const jobs = await read(run);
      // GitHub starts nothing over an unpaid bill, so that has no result.
      const own = jobs.map(job =>
        causes.get(job.id) === 'runner'
          ? { ...job, result: /** @type {const} */ ('unclear') }
          : job
      );
      results.push(...resultsOf(run, own));
    } catch (error) {
      report(error);
      if (error instanceof Limited) {
        unfinished.push(run);
      }
    }
  }
  return { results, unfinished };
}
