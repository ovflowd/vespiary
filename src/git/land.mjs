import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { z } from 'zod';

import { conflict, isVespiaryError } from '#core/errors.mjs';
import { gitEnvironmentFrom } from '#executor/git.mjs';

import { fastForward } from './fast-forward.mjs';
import { buildGrant, releaseGrants } from './grant.mjs';
import { hostDeps } from './host-deps.mjs';
import { prepareTransport } from './transport.mjs';

/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Job} from '#services/types.d.ts' */

const STANDING = 'land.standing';
const REQUEST = 'land.request';
/**
 * @typedef {{base:string,branch:string,head:string,projectId:string,rebase:boolean,approval:string|null,grant:string|null,sourceHash:string}} LandRequest
 * @typedef {{id:string,name:string,actor:string,since:number,expiresAt:number,automatic:boolean,token:string,sourceHash:string}} Standing
 */

/** Binds approval to a remote without copying its URL into approval details.
 * @param {string} source - Project git URL
 * @returns {string} Remote fingerprint
 */
const fingerprint = source => createHash('sha256').update(source).digest('hex');

export const standingSchema = z.strictObject({
  project: z.string().min(1),
  hours: z.number().int().min(0).max(168),
  automatic: z.boolean().default(false),
});
export const landSchema = z.strictObject({
  rebase: z.boolean().default(false),
});

/**
 * Lists unexpired owner grants.
 * @param {ModuleContext} ctx - Daemon
 * @returns {Promise<Standing[]>} Grants
 */
export const standingList = async ctx => {
  const { kv } = ctx.services;
  const ids = await kv.keys(STANDING);
  const grants = [];
  for (const id of ids) {
    const grant = await kv.get(STANDING, id);
    if (grant?.expiresAt > ctx.clock.now()) {
      grants.push(grant);
    }
  }
  return grants;
};

/**
 * Replaces a project's standing grant, with zero hours revoking it.
 * @param {ModuleContext} ctx - Daemon
 * @param {z.output<typeof standingSchema>} input - Owner choice
 * @param {string} actor - Owner
 */
export const setStanding = async (ctx, input, actor) => {
  const { kv, projects, audit } = ctx.services;
  const project = await projects.get(input.project);
  if (project.sourceKind !== 'git') {
    throw conflict('Land requires a git project');
  }
  const since = ctx.clock.now();
  const grant = {
    id: project.id,
    name: project.name,
    actor,
    since,
    expiresAt: since + input.hours * 3600000,
    automatic: input.automatic,
    token: randomUUID(),
    sourceHash: fingerprint(project.source),
  };
  await audit.record({
    action: input.hours ? 'land.grant' : 'land.revoke',
    actor,
    via: 'api',
    target: project.id,
    data: grant,
  });
  if (input.hours) {
    await kv.set(STANDING, project.id, grant);
  } else {
    await kv.delete(STANDING, project.id);
  }
};

/**
 * Requires a positive verdict on the exact pushed commit.
 * @param {Job} job - Candidate
 * @param {Job|null} review - Latest round
 * @returns {boolean} Whether eligible
 */
export const reviewed = (job, review) =>
  job.kind === 'agent' &&
  job.mode === 'rw' &&
  job.state === 'succeeded' &&
  job.metadata.pushed === true &&
  !job.pushError &&
  !job.metadata.landed &&
  !job.metadata.rebaseJob &&
  typeof job.metadata.commit === 'string' &&
  /^[a-f0-9]{40}$/.test(job.metadata.commit) &&
  review?.state === 'succeeded' &&
  review.projectId === job.projectId &&
  review.metadata.baseCommit === job.metadata.commit &&
  review.metadata.reviewApproved === true;

/**
 * Pins the job and destination named in the human-facing request.
 * @param {ModuleContext} ctx - Daemon
 * @param {string} id - Job
 * @param {boolean} rebase - Allow a follow-up
 * @returns Approved target and project
 */
const targetOf = async (ctx, id, rebase) => {
  const { jobs, projects } = ctx.services;
  const job = await jobs.get(id);
  const project = await projects.get(job.projectId);
  const review = await jobs.latestReview(id);
  const base = job.baseRef ?? job.metadata.baseBranch;
  if (
    !reviewed(job, review) ||
    project.sourceKind !== 'git' ||
    !job.branch ||
    typeof base !== 'string' ||
    !/^([\w./-]+)$/.test(base)
  ) {
    throw conflict(
      'Land needs a successful pushed git job and an APPROVED latest review of its head without blockers'
    );
  }

  const detail = {
    base,
    branch: job.branch,
    head: job.metadata.commit,
    projectId: project.id,
    sourceHash: fingerprint(project.source),
    rebase,
  };
  return { detail, project };
};

/**
 * Captures the reviewed refs before requesting human consent.
 * @param {ModuleContext} ctx - Daemon
 * @param {string} id - Job
 * @param {string} by - Requester
 * @param {boolean} rebase - Permit a follow-up
 * @returns {Promise<string>} Request status
 */
export const requestLand = async (ctx, id, by, rebase) => {
  const { kv, approvals } = ctx.services;
  const { detail, project } = await targetOf(ctx, id, rebase);
  const standing = await kv.get(STANDING, project.id);
  const existing = await kv.get(REQUEST, id);
  if (existing) {
    return 'Land already requested';
  }
  let approval = null;
  if (!(
    standing?.expiresAt > ctx.clock.now() &&
    standing.sourceHash === detail.sourceHash
  )) {
    approval = await approvals.create(
      {
        kind: 'land',
        requestedBy: by,
        jobId: id,
        detail,
        summary: `Land ${project.name} job ${id} at ${detail.head} on ${detail.base}${rebase ? ' or queue a rebase for fresh review' : ''}`,
        timeoutSec: 3600,
      },
      { system: true }
    );
  }
  const filed = await kv.compareAndSet(REQUEST, id, undefined, {
    ...detail,
    approval: approval?.id ?? null,
    grant: approval ? null : standing.token,
  });
  if (!filed) {
    if (approval) {
      await approvals.cancel(approval.id, { by });
    }
    return 'Land already requested';
  }
  return approval ? `Awaiting approval ${approval.ref}` : 'Land queued';
};

/**
 * Rechecks consent at execution time.
 * @param {ModuleContext} ctx - Daemon
 * @param {string} id - Job
 * @param {LandRequest} request - Internal request
 * @returns {Promise<string|null>} Approver or pending
 */
const consent = async (ctx, id, request) => {
  const { approvals, kv } = ctx.services;
  if (request.approval) {
    const a = await approvals.get(request.approval);
    if (a.kind === 'land' && a.jobId === id && a.expiresAt > ctx.clock.now()) {
      if (a.state === 'pending') {
        return null;
      }
      if (a.state === 'approved' && a.decidedBy) {
        return a.decidedBy;
      }
    }
  } else {
    const grant = await kv.get(STANDING, request.projectId);
    if (grant?.token === request.grant && grant.expiresAt > ctx.clock.now()) {
      return grant.actor;
    }
  }
  throw conflict('Land approval denied, revoked or expired');
};

/** Rechecks leadership, review and consent at the push boundary.
 * @param {ModuleContext} ctx - Daemon
 * @param {string} id - Job
 * @param {LandRequest} request - Approved target
 * @param {string} actor - Approver
 */
const check = async (ctx, id, request, actor) => {
  const { jobs } = ctx.services;
  const { head, branch } = request;
  const leader = await ctx.verifyLeader();
  const current = await jobs.get(id);
  const review = await jobs.latestReview(id);
  const project = await ctx.services.projects.get(current.projectId);
  const who = await consent(ctx, id, request);
  if (
    !leader ||
    fingerprint(project.source) !== request.sourceHash ||
    actor !== who ||
    !reviewed(current, review) ||
    current.metadata.commit !== head ||
    current.branch !== branch ||
    current.projectId !== request.projectId
  ) {
    throw conflict('Land checks changed');
  }
};
/**
 * Records the actual update or queues a fresh job for review.
 * @param {ModuleContext} ctx - Daemon
 * @param {Job} job - Job
 * @param {LandRequest} request - Approved target
 * @param {{actor:string,old:string|null}} outcome - Approver and former base
 */
const record = async (ctx, job, request, { actor, old }) => {
  const { jobs, audit, queue } = ctx.services;
  const { id, projectId } = job;
  const { base, head } = request;
  if (!old) {
    if (!request.rebase) {
      throw conflict('Base moved. Choose Rebase and land for a new job.');
    }
    await check(ctx, id, request, actor);
    const next = await queue.enqueue(
      {
        project: projectId,
        parentId: id,
        baseRef: base,
        mode: 'rw',
        title: `Rebase ${job.title}`.slice(0, 200),
        prompt: `Reapply the changes from ${job.metadata.baseCommit}..${head} on the current base, resolving conflicts and running tests. Leave the changes uncommitted for a fresh review and Land approval.`,
      },
      { by: actor }
    );
    await jobs.markLand(id, {
      rebaseJob: next.id,
      landStatus: `Rebase queued for review ${next.id}`,
    });
    return;
  }
  await audit.record({
    actor,
    via: 'land',
    action: 'job.land',
    target: id,
    data: {
      base,
      old,
      new: head,
      approval: request.approval,
      grant: request.grant,
    },
  });
  await jobs.markLand(id, {
    landed: { base, old, head, actor },
    landStatus: `Landed on ${base} at ${head}`,
  });
};

/**
 * Uses fresh push credentials without trusting a job's local git config.
 * @param {ModuleContext} ctx - Daemon
 * @param {Job} job - Candidate
 * @param {LandRequest} request - Approved target
 * @param {string} actor - Approver
 */
const execute = async (ctx, job, request, actor) => {
  const { services, log } = ctx;
  const { projects } = services;
  const { id, projectId } = job;
  const project = await projects.get(projectId);
  if (fingerprint(project.source) !== request.sourceHash) {
    throw conflict('Project remote changed');
  }
  const deps = { services, log, host: hostDeps(ctx) };
  const grant = await buildGrant(deps, {
    jobId: id,
    projectId,
    purpose: 'push',
    mode: 'rw',
  });
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(async () => {
    await releaseGrants(deps, id);
  });
  const transport = await prepareTransport(ctx.paths.home, grant.transport);
  cleanup.defer(transport.dispose);
  const cwd = await mkdtemp(join(ctx.paths.home, 'land-'));
  cleanup.defer(() => rm(cwd, { recursive: true, force: true }));
  const settings = await services.settings.get('executor');
  const verify = grant.identity
    ? Boolean(grant.signing)
    : settings.signing.enabled;
  const { head, branch, base } = request;
  /** Confirms the same approval still applies. */
  const authorize = () => check(ctx, id, request, actor);
  await authorize();
  const old = await fastForward(
    {
      cwd,
      env: { ...gitEnvironmentFrom(ctx.env ?? process.env), ...transport.env },
      timeoutMs: 120000,
    },
    {
      source: project.source,
      head,
      base,
      branch,
      verify,
      publicKey: grant.signing?.publicKey ?? settings.signing.publicKey,
    },
    authorize
  );
  await record(ctx, job, request, { actor, old });
};

/**
 * Selects at most one eligible job per project in completion order.
 * @param {ModuleContext} ctx - Leader
 */
const automatic = async ctx => {
  const { jobs } = ctx.services;
  const grants = await standingList(ctx);
  for (const grant of grants) {
    const project = await ctx.services.projects.find(grant.id);
    if (
      !grant.automatic ||
      !project ||
      fingerprint(project.source) !== grant.sourceHash
    ) {
      continue;
    }
    const candidates = await jobs.landCandidates(grant.id, grant.since);
    for (const job of candidates) {
      if (job.metadata.landStatus || !job.metadata.pushed) {
        continue;
      }
      const review = await jobs.latestReview(job.id);
      if (reviewed(job, review)) {
        try {
          await requestLand(ctx, job.id, 'auto', true);
        } catch (error) {
          ctx.log.warn({ err: error, jobId: job.id }, 'Automatic Land skipped');
          continue;
        }
        break;
      }
    }
  }
};

/**
 * Runs serially on the leader. A failed push needs a fresh request.
 * @param {ModuleContext} ctx - Daemon
 */
export const sweepLand = async ctx => {
  if (!ctx.isLeader()) {
    return;
  }
  const { kv, jobs } = ctx.services;
  await automatic(ctx);
  const ids = await kv.keys(REQUEST);
  for (const id of ids) {
    const request = await kv.get(REQUEST, id);
    if (!request) {
      continue;
    }
    try {
      const actor = await consent(ctx, id, request);
      if (!actor) {
        continue;
      }
      const job = await jobs.get(id);
      await execute(ctx, job, request, actor);
    } catch (error) {
      ctx.log.warn({ err: error, jobId: id }, 'Land failed');
      const landStatus =
        isVespiaryError(error) && error.code === 'E_CONFLICT'
          ? error.message
          : 'Land failed. Check the git account and remote.';
      await jobs.markLand(id, { landStatus }).catch(() => {});
    }
    await kv.compareAndSet(REQUEST, id, request, undefined);
  }
};
