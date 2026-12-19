import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

import { conflict } from '#core/errors.mjs';
import { pathExists } from '#core/fs.mjs';
import { createKeyedLocks } from '#core/schedule.mjs';
import { buildGrant, releaseGrants } from '#git/grant.mjs';
import { hostDeps } from '#git/host-deps.mjs';
import { watchPush } from '#git/ownership.mjs';
import { effectivePolicy } from '#git/policy.mjs';
import { prepareTransport } from '#git/transport.mjs';
import { retryCheckpoint } from '#services/job-branch.mjs';
import { scrubText } from '#services/logs.mjs';
import { isFileProject } from '#services/projects.mjs';

import { HARDENED_GIT } from './constants.mjs';
import { git, gitEnvironmentFrom } from './git.mjs';
import { publish, repositoryIdentity, UNKNOWN_REPOSITORY } from './publish.mjs';
import { PushSecurityError } from './push.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Job, Project, PushCheckpoint } from '#services/types.d.ts' */

/**
 * Rejects jobs without a saved commit, including jobs from older nodes
 * whose metadata cannot be trusted to have the expected types.
 *
 * @param {Job} job - Job to publish
 * @returns {string} Full commit id
 */
const savedCommit = job => {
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
  return commit;
};

/**
 * Checks the local clone and branch before requesting a fresh credential.
 *
 * @param {ModuleContext} ctx - Daemon
 * @param {import('#services/types.d.ts').Project} project - Job's project
 * @param {string} commit - Saved object
 * @param {boolean} verifyOnly - No push or hooks during a retry check
 * @returns The verified target and git options
 */
const pushTarget = async (ctx, project, commit, verifyOnly) => {
  const defaults = await ctx.services.settings.get('gitPolicy');
  const policy = effectivePolicy(defaults, project.providerOverrides);
  if (!verifyOnly && (policy.prePush.length || policy.repoPrePush)) {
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
 * Use fresh credentials and the original repository binding for both a
 * deferred push and a read-only retry check.
 * @param {ModuleContext} ctx - Daemon
 * @param {Job} job - Finished job
 * @param {Project} project - Current project
 * @param {{commit:string,destination?:string,checkpoint?:PushCheckpoint,verifyOnly?:false}|{checkpoint:PushCheckpoint,verifyOnly:true}} request - Saved publication
 */
const accessRemote = async (ctx, job, project, request) => {
  const { checkpoint, verifyOnly } = request;
  const commit = verifyOnly ? checkpoint.commit : request.commit;
  const { services, paths, log } = ctx;
  const { id } = job;
  // A retry can reach another daemon while this one is still checking.
  const grantKey = verifyOnly ? `${id}:verify:${randomUUID()}` : id;
  const deps = { services, host: hostDeps(ctx), log, grantKey };
  try {
    const options = await pushTarget(ctx, project, commit, Boolean(verifyOnly));
    let identity = verifyOnly
      ? checkpoint.identity
      : job.metadata.repositoryIdentity;
    if (!verifyOnly && request.destination !== undefined) {
      identity = await repositoryIdentity(project, options);
    }
    const grant = await buildGrant(deps, {
      jobId: id,
      projectId: project.id,
      purpose: 'push',
      mode: job.mode,
    });
    const transport = await prepareTransport(paths.home, grant.transport);
    try {
      if (!grant.pushProject || !grant.branchRules) {
        throw conflict('missing project or branch rules for push');
      }
      await publish(
        {
          project: grant.pushProject,
          audit: services.audit,
          observe: watchPush(services, project.id, id, grant),
          branchRules: grant.branchRules,
          account: grant.transport,
          identity,
          id,
          recordedBranch: job.branch,
          branch: verifyOnly ? checkpoint.branch : job.branch,
          commit,
          options,
          env: { ...options.env, ...transport.env },
        },
        checkpoint && { checkpoint, verifyOnly: Boolean(verifyOnly) }
      );
    } finally {
      await transport
        .dispose()
        .catch(() =>
          log.warn({ jobId: id }, 'could not clean up the git transport')
        );
    }
  } finally {
    await releaseGrants(deps, id).catch(() =>
      log.warn({ jobId: id }, 'could not release git grants')
    );
  }
};

/**
 * @param {ModuleContext} ctx - Daemon handling retry
 * @param {Job} job - Failed job
 * @param {PushCheckpoint} checkpoint - Original repository and protected refs
 */
export const verifyFailedPush = (ctx, job, checkpoint) =>
  pushes.run(job.id, async () => {
    try {
      const project = await ctx.services.projects.get(job.projectId);
      await accessRemote(ctx, job, project, {
        verifyOnly: true,
        checkpoint,
      });
    } catch {
      throw conflict(
        'retry refused: daemon could not re-verify the remote against the original protected refs'
      );
    }
  });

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
  const { services } = ctx;
  const job = await services.jobs.get(id);
  const pushed = job.state === 'succeeded' && job.metadata.pushed === true;
  if (destination === undefined && pushed) {
    return job;
  }
  const commit = savedCommit(job);
  if (job.leaseNode !== ctx.nodeId) {
    const node = job.leaseNode;
    throw conflict(`push this branch on the node that ran the job: ${node}`);
  }
  const project = await services.projects.get(job.projectId);
  checkDestination(job, project, destination);
  const checkpoint = retryCheckpoint(
    job.metadata.pushCheckpoint,
    job.pushError
  );
  try {
    await accessRemote(ctx, job, project, { commit, destination, checkpoint });
  } catch (error) {
    const message = scrubText(/** @type {Error} */ (error).message);
    if (error instanceof PushSecurityError) {
      await securityAlert(ctx, id, message);
    }
    await services.jobs.recordPush(
      job,
      message,
      error instanceof PushSecurityError ? error.checkpoint : checkpoint
    );
    throw conflict(message);
  }
  return services.jobs.recordPush(job, null);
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
