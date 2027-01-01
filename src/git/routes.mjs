/** @import { Branch } from './branches/types.d.ts' */

import { hash } from 'node:crypto';

import { z } from 'zod';

import { authOf } from '#api/auth/caller.mjs';
import {
  jobFor,
  requireAction,
  requireAdmin,
  requireRead,
  requireRole,
  requireWholeRead,
} from '#api/auth/guard.mjs';
import { assertMayIn } from '#api/auth/rights.mjs';
import {
  isProjectLimited,
  visibleProject,
} from '#api/auth/scope/visibility.mjs';
import { mountRoutes } from '#api/mount-routes.mjs';
import { validate } from '#api/validation.mjs';
import { nodeOf, requireNode } from '#cluster/binding.mjs';
import { conflict, invalid } from '#core/errors.mjs';
import { publicView } from '#services/git.mjs';
import { gitHostRoutes } from '#src/githosts/routes.mjs';

import { cleanup, cleanupRequest } from './branches/cleanup.mjs';
import { ciRoutes } from './ci/routes.mjs';
import { MAX_SIGN_BYTES } from './constants.mjs';
import { doctorChecks } from './doctor.mjs';
import { buildGrant, releaseGrants } from './grant.mjs';
import { accountView } from './job-tools.mjs';
import { projectRows } from './mapping-routes.mjs';
import { publications } from './queue/publications.mjs';
import { linkRoutes } from './routes-links.mjs';
import { manageRoutes } from './routes-manage.mjs';
import { personalRoutes } from './routes-personal.mjs';
import { signForJob } from './signing.mjs';

/** @import { GrantDeps } from './grant.mjs' */
/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import { RouteSpec } from '#api/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { DeviceFlows } from './device.mjs' */
/** @import { HostDeps } from './types.d.ts' */

/**
 * @typedef {ModuleContext & { host: HostDeps, devices: DeviceFlows }} GitRouteContext
 */

export const signBody = z.strictObject({
  jobId: z.string().min(1).max(100).optional(),
  format: z.enum(['ssh', 'openpgp']),
  leaseToken: z.string().min(1).max(200).optional(),
  data: z.base64().max(Math.ceil((MAX_SIGN_BYTES * 4) / 3) + 4),
});

export const grantBody = z.strictObject({
  jobId: z.string().min(1).max(100),
  leaseToken: z.string().min(1).max(200),
  purpose: z.enum(['job', 'push', 'commit', 'publications']).default('job'),
});

export const releaseBody = z.strictObject({
  jobId: z.string().min(1).max(100),
  leaseToken: z.string().min(1).max(200),
});

/**
 * Accounts, profiles and what each project uses: everything the Git page and
 * `vespiary git` show.
 *
 * @param {GitRouteContext} ctx - The route context
 * @returns {Promise<Record<string, unknown>>} The overview
 */
const overview = async ctx => {
  const accounts = await ctx.services.git.listAccounts();
  const profiles = await ctx.services.git.listProfiles();
  const projects = await projectRows(ctx);

  return {
    accounts: accounts.map(accountView),
    profiles: profiles.map(publicView),
    projects,
  };
};

/**
 * The git checks `vespiary doctor` shows.
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The checks
 */
const doctor = async (ctx, request) => {
  const everyProject = !isProjectLimited(authOf(request));
  const checks = await doctorChecks(ctx.services, ctx.clock.now(), {
    everyProject,
  });

  return { checks };
};

/**
 * Signs a commit or tag for the job of the calling agent token, with its
 * project's profile key. For a key that only this node's signer holds, the
 * request also has to prove the job's lease.
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The signature
 */
const sign = async (ctx, request) => {
  const body = validate(signBody, request.body, 'body');
  const jobId = jobFor(authOf(request), body.jobId);
  if (!jobId) {
    throw invalid('name the job to sign for');
  }

  const data = Buffer.from(body.data, 'base64');
  if (data.length > MAX_SIGN_BYTES) {
    throw invalid('the payload is too large to sign');
  }

  const result = await signForJob(
    { services: ctx.services, host: ctx.host, clock: ctx.clock },
    { jobId, format: body.format, data, leaseToken: body.leaseToken }
  );

  return result;
};

/**
 * Cancellation clears the live lease. Bind revocation to the original
 * attempt without storing its fencing token in a KV key.
 *
 * @param {GitRouteContext} ctx - Route context
 * @param {string} nodeId - Authenticated node
 * @param {{jobId:string, leaseToken:string}} body - Attempt
 * @returns {GrantDeps} Grant dependencies
 */
const grantDeps = (ctx, nodeId, { jobId, leaseToken }) => ({
  services: ctx.services,
  host: ctx.host,
  log: ctx.log,
  grantKey: hash('sha256', JSON.stringify([nodeId, jobId, leaseToken])),
});

/**
 * A satellite's grant for a job it holds: the primary's accounts and profiles.
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The response
 * @returns {Promise<unknown>} The grant
 */
const nodeGrant = async (ctx, request, reply) => {
  const body = validate(grantBody, request.body, 'body');
  const nodeId = await nodeOf(ctx.services, request);
  const jobs = await ctx.services.queue.leasedBy(nodeId);
  const job = jobs.find(
    row => row.id === body.jobId && row.leaseToken === body.leaseToken
  );
  if (!job) {
    throw conflict(`job ${body.jobId} is not leased with this token`);
  }
  if (body.purpose === 'publications') {
    if (job.mode !== 'rw') {
      throw conflict('Only writable jobs can verify a push');
    }
    const project = await ctx.services.projects.get(job.projectId);
    reply.header('cache-control', 'no-store');
    return publications(ctx.services.kv, project.id, project.source);
  }
  if (body.purpose === 'push' && job.mode !== 'rw') {
    throw conflict('Only writable jobs can push');
  }
  const grant = await buildGrant(grantDeps(ctx, nodeId, body), {
    jobId: body.jobId,
    projectId: job.projectId,
    purpose: body.purpose,
    mode: job.mode,
    baseRef: job.baseRef,
    job,
  });

  reply.header('cache-control', 'no-store');
  return grant;
};

/**
 * Revokes the tokens minted for a satellite's job.
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} How many were revoked
 */
const nodeRelease = async (ctx, request) => {
  const body = validate(releaseBody, request.body, 'body');
  const nodeId = await nodeOf(ctx.services, request);
  const revoked = await releaseGrants(grantDeps(ctx, nodeId, body), body.jobId);

  return { revoked };
};

/**
 * Registers the git routes: accounts, profiles, mappings, checks, device
 * sign-ins, job signing and the satellites' grants.
 *
 * @param {FastifyInstance} app - The /api/v1 scope
 * @param {GitRouteContext} ctx - The module context, host access and the
 * device flows
 * @returns {Promise<void>}
 */
export const registerGitRoutes = async (app, ctx) => {
  const admin = requireAdmin();
  const read = requireRead();
  const whole = requireWholeRead();
  const node = requireNode(ctx.config);
  /** @type {RouteSpec<GitRouteContext>[]} */
  const routes = [
    ...ciRoutes,
    {
      method: 'POST',
      url: '/git/cleanup',
      preHandler: requireAction('manage'),
      /**
       * Preview or apply a plan in a project the caller manages.
       * @param {GitRouteContext} context - Primary
       * @param {FastifyRequest} request - Their request
       * @returns {Promise<{ restored: { name: string; sha: string; expires: number; }; remove?: undefined; keep?: undefined; confirm?: undefined; groups?: undefined; backups?: undefined; paused?: undefined; deleted?: undefined; } | { remove: (Branch & { reason: string; })[]; keep: { name: string; reason: string; }[]; confirm: string; groups: { remove: { reason: string; count: number | undefined; names: string[] | undefined; }[]; keep: { reason: string; count: number | undefined; names: string[] | undefined; }[]; }; backups: { name: string; sha: string; expires: number; }[]; paused: boolean; restored?: undefined; deleted?: undefined; } | { deleted: (Branch & { reason: string; })[]; keep: { name: string; reason: string; }[]; groups: { remove: { reason: string; count: number | undefined; names: string[] | undefined; }[]; keep: { reason: string; count: number | undefined; names: string[] | undefined; }[]; }; backups: { name: string; sha: string; expires: number; }[]; restored?: undefined; remove?: undefined; confirm?: undefined; paused?: undefined; }>}
       * The cleanup result for the authenticated actor's request.
       */
      handler: async (context, request) => {
        const auth = authOf(request);
        const { actor, personId, tokenId } = auth;
        const input = validate(cleanupRequest, request.body, 'body');
        const project = await visibleProject(
          context.services,
          auth,
          input.project
        );
        assertMayIn(auth, 'manage', project);
        return cleanup(
          context,
          {
            ...input,
            project: project.id,
            behind: { actorPersonId: personId, tokenId },
          },
          actor
        );
      },
    },
    { method: 'GET', url: '/git', preHandler: whole, handler: overview },
    { method: 'GET', url: '/git/doctor', preHandler: read, handler: doctor },
    {
      method: 'POST',
      url: '/git/sign',
      preHandler: requireRole('agent'),
      handler: sign,
    },
    {
      method: 'POST',
      url: '/cluster/git/grant',
      preHandler: node,
      handler: nodeGrant,
    },
    {
      method: 'POST',
      url: '/cluster/git/release',
      preHandler: node,
      handler: nodeRelease,
    },
    ...manageRoutes({ admin, read, whole }),
    ...gitHostRoutes(admin),
    ...personalRoutes(),
    ...linkRoutes(),
  ];
  mountRoutes(app, ctx, routes);
};
