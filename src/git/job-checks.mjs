import { checkRunsSchema } from '#executor/check-report.mjs';
import {
  DEFAULT_BRANCH_PREFIX,
  FALLBACK_BRANCH_PREFIX,
} from '#services/constants.mjs';

import { branchName, jobBranch } from './branches/work-target.mjs';
import { effectivePolicy } from './policy.mjs';
import { joinsByItself, laneFor, policyFor } from './queue/policy.mjs';

/** @import {Job, Project, SettingsService} from '#services/types.d.ts' */
/** @typedef {Pick<Job,'branch'|'baseRef'|'metadata'>} Work */
/** @typedef {{settings:SettingsService,jobs:{get:(id:string)=>Promise<Work>,hasPull:(project:string,branches:string[])=>Promise<boolean>}}} Lookup */

/** Somebody can merge a pull request on the host, and a branch that a person
 * named may have one. The branch tells, since the job that opened the pull
 * request can be another round of the work.
 * @param {Lookup} services - Knows the pull requests
 * @param {Project} project - The job's project
 * @param {Work} work - A job
 * @param {string} base - Branch it starts from
 * @returns {Promise<boolean>} Whether only Vespiary lands its branch */
async function stays({ jobs }, project, { branch, metadata }, base) {
  if (
    metadata.pullRequest ||
    (branch &&
      !branch.startsWith(DEFAULT_BRANCH_PREFIX) &&
      !branch.startsWith(FALLBACK_BRANCH_PREFIX))
  ) {
    return false;
  }
  const branches = [branch, metadata.fixBranch, base];
  const pulled = await jobs.hasPull(
    project.id,
    branches.filter(name => typeof name === 'string')
  );
  return !pulled;
}

/** Metadata does not count here: whoever queues a job can write it.
 * @param {Lookup} services - Finds the job behind a job branch
 * @param {Project} project - The job's project
 * @param {Work} job - The job
 * @returns {Promise<string|undefined>} Branch the work is for, if it is known
 * and the work cannot get there from the host */
async function targetOf(services, project, job) {
  const seen = new Set();
  let work = job;
  while (true) {
    const ref = branchName(work.baseRef ?? project.defaultBranch ?? '');
    const below = jobBranch.exec(ref)?.[1];
    const own = await stays(services, project, work, ref);
    if (!own || seen.has(below)) {
      return;
    }
    if (!below) {
      return ref;
    }
    seen.add(below);
    work = await services.jobs.get(below);
  }
}

/** @param {Lookup} services - Settings and jobs
 * @param {Project} project - The job's project
 * @param {Work} [job] - The job
 * @returns {Promise<{checks:string[][],jobChecks?:string[][],queueReviewedWork:boolean}|undefined>} Queue policy if this branch uses the queue
 * @throws When the target has no queue that is on */
async function checksBeforeQueue(services, project, job) {
  const { settings } = services;
  const ctx = { services: { settings } };
  const policy = await policyFor(ctx, project);
  if (!job || !policy.checks.length) {
    return;
  }
  const defaults = await settings.get('gitPolicy');
  const { delivery } = effectivePolicy(defaults, project.providerOverrides);
  if (delivery !== 'branch' && delivery !== 'merge-queue') {
    return;
  }
  const target = await targetOf(services, project, job);
  if (target) {
    await laneFor(ctx, project, target);
    return policy;
  }
}

/**
 * The shorter list of checks for a job, `mergeQueue.jobChecks`. Only a merge
 * queue that is on and has checks runs all of them later, so work that can get
 * to its target another way, or for which nobody can tell, gets no such list.
 *
 * @param {Lookup} services - Settings and jobs
 * @param {Project} project - The job's project
 * @param {Work} [job] - The job
 * @returns {Promise<string[][]|undefined>} The list, or nothing when the job
 * runs the checks of the queue
 */
export async function jobChecksFor(services, project, job) {
  try {
    const policy = await checksBeforeQueue(services, project, job);
    return policy?.jobChecks?.length ? policy.jobChecks : undefined;
  } catch {
    return undefined;
  }
}

/** @param {Lookup} services - Settings and jobs
 * @param {Project} project - The job's project
 * @param {Work} work - Candidate for automatic enrollment
 * @returns {Promise<string[]>} Only verified commands from the final gate */
export async function passedChecksFor(services, project, work) {
  const { gatePassed, gateCommit, commit, checkRuns, pushed, gateChecks } =
    work.metadata;
  if (
    pushed !== true ||
    gatePassed !== true ||
    !commit ||
    gateCommit !== commit
  ) {
    return [];
  }
  const runs = checkRunsSchema.safeParse(checkRuns).data;
  if (!runs?.length) {
    return [];
  }
  try {
    const queue = await checksBeforeQueue(services, project, work);
    if (!queue || !joinsByItself(project, queue, true)) {
      return [];
    }
    const commands =
      gateChecks === 'jobChecks' ? queue.jobChecks : queue.checks;
    return (commands ?? [])
      .map(argv => JSON.stringify(argv))
      .filter((command, index) => {
        const run = runs.findLast(
          item => item.index === index && item.state !== 'target'
        );
        return (
          run?.reason === 'exit' &&
          run.code === 0 &&
          (!run.state || run.state === 'passed') &&
          run.command === command
        );
      });
  } catch {
    return [];
  }
}
