import { mkdtempDisposable } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getTunnelHub } from '#cluster/tunnel/hub.mjs';
import { conflict, unavailable } from '#core/errors.mjs';
import { pathExists } from '#core/file-entry.mjs';
import { createKeyedLocks } from '#core/schedule.mjs';
import { jobBranchOwner, watchPush } from '#git/branches/ownership.mjs';
import { buildGrant, releaseGrants } from '#git/grant.mjs';
import { hostDeps } from '#git/host-deps.mjs';
import { effectivePolicy } from '#git/policy.mjs';
import { watchLandings } from '#git/queue/publications.mjs';
import { DEFAULT_BRANCH_PREFIX } from '#services/constants.mjs';
import {
  allowsJobBranch,
  assertJobBranch,
  inSeries,
  publishableBranch,
} from '#services/job-branch.mjs';
import { hasUnpushedCommit } from '#services/job-model.mjs';
import { scrubText } from '#services/logs/redaction.mjs';
import { isFileProject } from '#services/projects.mjs';

import { HARDENED_GIT } from './constants.mjs';
import { git, gitEnvironmentFrom, recoveryRef } from './git.mjs';
import {
  askMember,
  attemptOf,
  reachesClone,
  takePushes,
} from './member-push.mjs';
import {
  publishRound,
  repositoryIdentity,
  UNKNOWN_REPOSITORY,
} from './publish.mjs';
import { PushSecurityError } from './push.mjs';
import { importPack, receivePack } from './saved-receive.mjs';
import { pushAccess, savedNotice, unanswered } from './unpushed.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import {Project,  Job } from '#services/types.d.ts' */

/**
 * Rejects jobs without a saved commit, including jobs from older nodes
 * whose metadata cannot be trusted to have the expected types.
 *
 * @param {Job} job - Job to publish
 * @returns {string} Full commit id
 */
const savedCommit = job => {
  if (
    job.state !== 'succeeded' ||
    job.mode !== 'rw' ||
    !job.branch ||
    !hasUnpushedCommit(job.metadata)
  ) {
    throw conflict('job has no unpushed commit');
  }
  return String(job.metadata.commit);
};

/**
 * Checks the local clone and branch before requesting a fresh credential.
 *
 * @param {ModuleContext} ctx - Daemon
 * @param {Project} project - Job's project
 * @param {string} commit - Saved object
 * @param {()=>Promise<{cwd:string,env:Record<string,string>}>} [receive] - Remote recovery
 * @returns {Promise<{ cwd: string; env: Record<string, string>; }>} The verified target and git options
 */
const pushTarget = async (ctx, project, commit, receive) => {
  const defaults = await ctx.services.settings.get('gitPolicy');
  const policy = effectivePolicy(defaults, project.providerOverrides);
  if (policy.prePush.length || policy.repoPrePush) {
    throw conflict('Pre-push hooks require a new isolated job');
  }
  if (receive) {
    return receive();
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
 * @param {boolean} held - Whether the commit was found on this node
 * @returns {Promise<Error>} E_UNAVAILABLE when the same push can work later
 */
const recordFailure = async (ctx, job, error, held) => {
  const reason = scrubText(/** @type {Error} */ (error).message, 1000);
  if (error instanceof PushSecurityError) {
    await securityAlert(ctx, job.id, reason);
  }
  const later = unanswered(error);
  // A clone that is gone or lacks the commit holds no saved work to name.
  const message =
    held && !(error instanceof PushSecurityError)
      ? savedNotice(
          ctx,
          reason,
          job.leaseNode !== ctx.nodeId
            ? (job.leaseNode ?? undefined)
            : undefined
        )
      : reason;
  await ctx.services.jobs.recordPush(job, message);
  return later ? unavailable(message) : conflict(message);
};

/**
 * Recovery can never override an identity, including an explicit unsafe null.
 *
 * @param {Job} job - Finished job
 * @param {Project} project - Current project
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

/** @param {ModuleContext} ctx - Daemon
 * @param {Job} job - Saved work
 * @returns {Promise<{hub:NonNullable<ReturnType<typeof getTunnelHub>>,temp:Awaited<ReturnType<typeof mkdtempDisposable>>}|null>} Receiver for another node
 */
async function remoteSource(ctx, job) {
  const remote = job.leaseNode !== ctx.nodeId;
  const hub = remote && getTunnelHub(ctx);
  if (remote && (!hub || !job.leaseNode || !hub.connected(job.leaseNode))) {
    throw conflict(
      `Reconnect node ${job.leaseNode || 'unknown'} to the primary, then use Push again or vespiary jobs push`
    );
  }
  if (!hub) {
    return null;
  }
  const temp = await mkdtempDisposable(join(tmpdir(), 'vespiary-recover-'));
  return { hub, temp };
}

/**
 * Publishes the recorded object even after worktree cleanup. Never use HEAD
 * here, since the clone or a later job can be on a different commit.
 *
 * @param {ModuleContext} ctx - The daemon handling the request
 * @param {string} id - Finished job
 * @param {string} [destination] - Explicit owner authorization for a legacy job
 * @param {string} [attempt] - Attempt approved on another member
 * @returns {Promise<Job>} The job after a successful push
 */
const pushOnce = async (ctx, id, destination, attempt) => {
  const { services, log } = ctx;
  const job = await services.jobs.get(id);
  if (attempt !== undefined && attempt !== attemptOf(job)) {
    throw conflict('job changed before pushing');
  }
  const pushed = job.state === 'succeeded' && job.metadata.pushed === true;
  if (destination === undefined && pushed) {
    return job;
  }
  const commit = savedCommit(job);
  const remote = await remoteSource(ctx, job);
  await using temp = remote?.temp;
  const project = await services.projects.get(job.projectId);
  checkDestination(job, project, destination);
  let published;
  let options;
  /** @type {Awaited<ReturnType<typeof receivePack>>|undefined} */
  let source;
  const deps = { services, host: hostDeps(ctx), log };
  try {
    options = await pushTarget(
      ctx,
      project,
      commit,
      remote && temp
        ? async () => {
            const input = { job, project };
            source = await receivePack(ctx, remote.hub, input, temp.path);
            return source.options;
          }
        : undefined
    );
    published = await sendSaved(ctx, job, {
      deps,
      project,
      options,
      destination,
      commit,
      source,
    });
  } catch (error) {
    const failure = await recordFailure(ctx, job, error, Boolean(options));
    throw failure;
  } finally {
    await releaseGrants(deps, id);
  }
  const recorded = await services.jobs.recordPush(job, null, published);
  if (source) {
    await source.release();
  } else {
    await recoveryRef(options, id, commit, true);
  }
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
export const pushJob = async (ctx, id) => {
  if (ctx.config?.cluster.mode === 'member') {
    const job = await ctx.services.jobs.get(id);
    if (!job.metadata.pushed && !reachesClone(ctx, job.leaseNode)) {
      savedCommit(job);
      return askMember(ctx, job);
    }
  }
  return pushes.run(id, () => pushOnce(ctx, id));
};

/** @param {ModuleContext} ctx - Member
 * @returns {Promise<void>} Once outstanding requests have been served
 */
export const servePushes = ctx =>
  takePushes(ctx, (id, attempt) =>
    pushes.run(id, () => pushOnce(ctx, id, undefined, attempt))
  );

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

/** @param {ModuleContext} ctx - Daemon
 * @param {Job} job - Saved work
 * @param {{deps:Parameters<typeof buildGrant>[0],project:Project,options:Awaited<ReturnType<typeof pushTarget>>,destination?:string,commit:string,source?:Awaited<ReturnType<typeof receivePack>>}} input - Verified source
 * @returns {ReturnType<typeof publishRound>} Publication
 */
async function sendSaved(
  { services, paths },
  job,
  { deps, project, options, destination, commit, source }
) {
  const { id } = job;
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
    const owner = job.autopilot?.root ?? id;
    const series = await services.jobs.publicationLineage(project.id, [id]);
    const custom = foreignBranch(job, series, grant);
    /** @type {Parameters<typeof publishRound>[0]} */
    const target = {
      names: { services, job, identity: grant.identity },
      project: grant.pushProject,
      owner: jobBranchOwner(services.kv, project.id, id),
      landings: watchLandings(services.kv, project.id, grant.pushProject),
      observe: watchPush(
        services,
        { projectId: project.id, jobId: id, now: deps.host.now },
        grant
      ),
      branchRules: grant.branchRules,
      account: grant.transport,
      identity,
      id: custom ? id : owner,
      createOnly: custom ? 'absent' : undefined,
      recordedBranch: job.branch,
      start: job.metadata.fixCommit,
      branch: custom ? DEFAULT_BRANCH_PREFIX + id : job.branch,
      commit,
      options,
      env: { ...options.env, ...transport.env },
    };
    if (source) {
      await importPack(target, source);
    }
    return await publishRound(target, id, { moved: true });
  } finally {
    await transport.dispose();
  }
}

/**
 * Only a branch of the job's series or a name the project allows now may move.
 * Older releases allowed any custom output, and the node that ran the job
 * reports the name.
 *
 * @param {Job} job - Saved work
 * @param {string[]} series - The work it continues
 * @param {{branchRules?:string[],pushProject?:{jobBranchPatterns?:string[]}|null}} grant - Fresh push grant
 * @returns {boolean} Whether the work goes to the job's own branch instead
 */
function foreignBranch(job, series, { branchRules, pushProject }) {
  const { branch } = job;
  const owner = job.autopilot?.root ?? job.id;
  if (
    !branch ||
    (publishableBranch(owner, branch, branch) &&
      inSeries([...series, owner], branch))
  ) {
    return false;
  }
  assertJobBranch(branch, branchRules);
  return !allowsJobBranch(branch, pushProject?.jobBranchPatterns);
}
