import { join } from 'node:path';

import { conflict, unavailable } from '#core/errors.mjs';
import { pathExists } from '#core/fs.mjs';
import { createKeyedLocks } from '#core/schedule.mjs';
import { buildGrant, releaseGrants } from '#git/grant.mjs';
import { hostDeps } from '#git/host-deps.mjs';
import { watchPush } from '#git/ownership.mjs';
import { effectivePolicy } from '#git/policy.mjs';
import { DEFAULT_BRANCH_PREFIX } from '#services/constants.mjs';
import { scrubText } from '#services/logs.mjs';
import { isFileProject } from '#services/projects.mjs';

import { HARDENED_GIT } from './constants.mjs';
import { git, gitEnvironmentFrom, recoveryRef } from './git.mjs';
import {
  DIVERGED,
  publish,
  repositoryIdentity,
  UNKNOWN_REPOSITORY,
} from './publish.mjs';
import { PushSecurityError } from './push.mjs';
import { pushAccess, savedNotice, unanswered } from './unpushed.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Job } from '#services/types.d.ts' */

/**
 * Rejects jobs without a saved commit, including jobs from older nodes
 * whose metadata cannot be trusted to have the expected types.
 *
 * @param {Job} job - Job to publish
 * @param {string} nodeId - Current node
 * @returns {string} Full commit id
 */
const savedCommit = (job, nodeId) => {
  const { commit, commits, pushed } = job.metadata;
  if (
    job.state !== 'succeeded' ||
    job.mode !== 'rw' ||
    !job.branch ||
    pushed !== false ||
    !Number.isSafeInteger(commits) ||
    commits < 1 ||
    typeof commit !== 'string' ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)
  ) {
    throw conflict('job has no unpushed commit');
  }
  if (job.leaseNode !== nodeId) {
    const node = job.leaseNode;
    throw conflict(`push this branch on the node that ran the job: ${node}`);
  }
  return commit;
};

/**
 * Checks the local clone and branch before requesting a fresh credential.
 *
 * @param {ModuleContext} ctx - Daemon
 * @param {import('#services/types.d.ts').Project} project - Job's project
 * @param {string} commit - Saved object
 * @returns The verified target and git options
 */
const pushTarget = async (ctx, project, commit) => {
  const defaults = await ctx.services.settings.get('gitPolicy');
  const policy = effectivePolicy(defaults, project.providerOverrides);
  if (policy.prePush.length || policy.repoPrePush) {
    throw conflict('Pre-push hooks require a new isolated job');
  }
  const cwd =
    project.sourceKind === 'git'
      ? ctx.paths.repo(project.name)
      : project.source;
  if (project.sourceKind === 'git') {
    const cloned = await pathExists(join(cwd, '.git'));
    const redirected = await pathExists(join(cwd, '.git', 'commondir'));
    if (!cloned || redirected) {
      throw conflict('the original project clone is unavailable');
    }
  }
  const options = { cwd, env: gitEnvironmentFrom(ctx.env ?? process.env) };
  await git([...HARDENED_GIT, 'cat-file', '-e', `${commit}^{commit}`], options);
  return options;
};

/**
 * @param {ModuleContext} ctx - Daemon
 * @param {string} id - Finished job
 * @param {string} message - Scrubbed verification error
 */
const securityAlert = async ({ services, log }, id, message) => {
  log.error({ jobId: id }, message);
  await services.eventsLog
    .append('alert', {
      subject: { kind: 'job', id },
      data: { level: 'error', kind: 'security', jobId: id, text: message },
    })
    .catch(() => log.warn({ jobId: id }, 'could not raise alert'));
};

/**
 * Records why the branch is still only here.
 *
 * @param {ModuleContext} ctx - Daemon
 * @param {Job} job - Finished job
 * @param {unknown} error - What stopped the push
 * @returns {Promise<Error>} E_UNAVAILABLE when the same push can work later
 */
const recordFailure = async (ctx, job, error) => {
  const reason = scrubText(/** @type {Error} */ (error).message, 1000);
  if (error instanceof PushSecurityError) {
    await securityAlert(ctx, job.id, reason);
  }
  const later = unanswered(error);
  const message = later ? savedNotice(ctx, reason) : reason;
  await ctx.services.jobs.recordPush(job, message);
  return later ? unavailable(message) : conflict(message);
};

/**
 * Recovery can never override an identity, including an explicit unsafe null.
 *
 * @param {Job} job - Finished job
 * @param {import('#services/types.d.ts').Project} project - Current project
 * @param {string} [destination] - Owner-confirmed URL
 */
const checkDestination = (job, project, destination) => {
  if (isFileProject(project)) {
    throw conflict('file projects use write approvals');
  }
  const recorded = job.metadata.repositoryIdentity;
  if (destination !== undefined) {
    if (
      recorded !== undefined ||
      project.sourceKind !== 'git' ||
      project.source !== destination
    ) {
      throw conflict(
        'Recovery requires a legacy job and the exact Git project URL'
      );
    }
  } else if (recorded === undefined) {
    throw conflict(UNKNOWN_REPOSITORY);
  }
};

/**
 * Keep a refreshed series branch intact and continue on a fresh round ref.
 * @param {Parameters<typeof publish>[0]} target - Verified saved object
 * @param {string} id - Job requesting recovery
 */
async function retryTarget(target, id) {
  const branch = `${DEFAULT_BRANCH_PREFIX}${id}-r1`;
  try {
    await publish(target);
    return target.branch;
  } catch (error) {
    if (
      !(error instanceof Error) ||
      error.message !== DIVERGED ||
      (target.id === id && !target.branch?.match(/-r[1-9]\d*$/)) ||
      target.branch === branch
    ) {
      throw error;
    }
    await publish({
      ...target,
      branch,
      recordedBranch: branch,
      createOnly: true,
    });
    return branch;
  }
}

/**
 * Publishes the recorded object even after worktree cleanup. Never use HEAD
 * here, since the clone or a later job can be on a different commit.
 *
 * @param {ModuleContext} ctx - The daemon handling the request
 * @param {string} id - Finished job
 * @param {string} [destination] - Explicit owner authorization for a legacy job
 * @returns {Promise<Job>} The job after a successful push
 */
const pushOnce = async (ctx, id, destination) => {
  const { services, paths, log } = ctx;
  const job = await services.jobs.get(id);
  const pushed = job.state === 'succeeded' && job.metadata.pushed === true;
  if (destination === undefined && pushed) {
    return job;
  }
  const commit = savedCommit(job, ctx.nodeId);
  const project = await services.projects.get(job.projectId);
  checkDestination(job, project, destination);
  let branch, options;
  const deps = { services, host: hostDeps(ctx), log };
  try {
    options = await pushTarget(ctx, project, commit);
    let identity = job.metadata.repositoryIdentity;
    if (destination !== undefined) {
      identity = await repositoryIdentity(project, options);
    }
    const { grant, transport } = await pushAccess(paths.home, () =>
      buildGrant(deps, {
        jobId: id,
        projectId: project.id,
        purpose: 'push',
        mode: job.mode,
      })
    );
    try {
      if (!grant.pushProject || !grant.branchRules) {
        throw conflict('missing project or branch rules for push');
      }
      const target = {
        project: grant.pushProject,
        observe: watchPush(services, project.id, id, grant),
        branchRules: grant.branchRules,
        account: grant.transport,
        identity,
        id: job.autopilot?.root ?? id,
        recordedBranch: job.branch,
        branch: job.branch,
        commit,
        options,
        env: { ...options.env, ...transport.env },
      };
      branch = await retryTarget(target, id);
    } finally {
      await transport.dispose();
    }
  } catch (error) {
    const failure = await recordFailure(ctx, job, error);
    throw failure;
  } finally {
    await releaseGrants(deps, id);
  }
  const recorded = await services.jobs.recordPush(job, null, branch);
  await recoveryRef(options, id, commit, true);
  return recorded;
};

const pushes = createKeyedLocks();

/**
 * Keep concurrent requests from publishing or releasing each other's grants.
 *
 * @param {ModuleContext} ctx - Daemon
 * @param {string} id - Finished job
 * @returns {Promise<Job>} Recorded result
 */
export const pushJob = (ctx, id) => pushes.run(id, () => pushOnce(ctx, id));

/**
 * Shares the ordinary push lock and publication safeguards.
 *
 * @param {ModuleContext} ctx - Daemon
 * @param {string} id - Finished job
 * @param {string} destination - URL confirmed in the owner's session
 * @returns {Promise<Job>} Recorded result
 */
export const recoverPush = (ctx, id, destination) =>
  pushes.run(id, () => pushOnce(ctx, id, destination));
