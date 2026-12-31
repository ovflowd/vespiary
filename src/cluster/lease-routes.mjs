import { withoutSeenTests } from '#api/auth/scope/visibility.mjs';
import { validate } from '#api/validation.mjs';
import { resolveQueue } from '#config/sections/merge-queue.mjs';
import { MINUTE_MS } from '#core/constants.mjs';
import { conflict, forbidden } from '#core/errors.mjs';
import { LEASE_REQUESTS } from '#services/constants.mjs';
import { namedForJob } from '#services/job-branch.mjs';

import { assertLeasedBy, nodeOf } from './binding.mjs';
import { LEASE_PROTOCOL, PRIMARY_FEATURES } from './constants.mjs';
import { satelliteReadiness } from './lease-terms.mjs';
import { gitRules, ruledProject, rulesToSend } from './primary-rules.mjs';
import { saveRecords } from './record-save.mjs';
import {
  completeBody,
  failBody,
  leaseBody,
  leaseRefBody,
  recordsBody,
  runningBody,
  samplesBody,
  usageBody,
} from './schemas.mjs';

/** @import { FastifyRequest } from 'fastify' */
/** @import { output, ZodType } from 'zod' */
/** @import { RouteSpec } from '#api/types.d.ts' */
/** @import { Job, NodeInfo, Project } from '#services/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { RemoteAgentAccess } from './types.d.ts' */

/**
 * Peers predating negotiation spoke protocol 1.
 * @param {number} [protocol] - Satellite lease protocol
 */
export const assertProtocol = (protocol = 1) => {
  if (protocol !== LEASE_PROTOCOL) {
    throw conflict(
      `Incompatible lease protocol ${protocol}, primary requires ${LEASE_PROTOCOL}. Update Vespiary before leasing jobs.`
    );
  }
};

/**
 * Exercises lease acquisition and fencing without taking a user's job.
 * @param {ModuleContext} ctx - Primary
 * @param {string} nodeId - Bound worker
 */
export const smokeLease = async (ctx, nodeId) => {
  const name = `updates.smoke.${nodeId}`;
  const result = await ctx.services.leases.acquire(name, nodeId, 10000);
  if (!result.acquired || !result.lease) {
    throw conflict('Smoke lease unavailable');
  }
  await ctx.services.leases.release(name, nodeId, result.lease.epoch);
};

/** An agent token outlives the job timeout by this much. */
const AGENT_TOKEN_SLACK_MS = 30 * MINUTE_MS;

/**
 * Where a satellite's agent reaches this node's MCP server.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {FastifyRequest} request - The satellite's request
 * @returns {Promise<string>} `instance.publicUrl`'s /mcp, else the request
 * host's
 */
const mcpUrl = async (ctx, request) => {
  const instance = await ctx.services.settings.get('instance');

  if (instance.publicUrl) {
    return new URL('/mcp', instance.publicUrl).href;
  }

  return `${request.protocol}://${request.host}/mcp`;
};

/**
 * Mints the job-scoped agent token a satellite's worker uses.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {FastifyRequest} request - The lease request
 * @param {string} jobId - The leased job
 * @returns {Promise<{ id: string, access: RemoteAgentAccess }>} The token id
 * and the access handed to the satellite
 */
const agentAccess = async (ctx, request, jobId) => {
  const swarm = await ctx.services.settings.get('swarm');
  const agent = await ctx.services.tokens.create({
    label: `job ${jobId}`,
    role: 'agent',
    ttl: swarm.jobTimeoutMin * MINUTE_MS + AGENT_TOKEN_SLACK_MS,
    scope: `job:${jobId}`,
  });
  await ctx.services.memories.grant(agent.id);
  const url = await mcpUrl(ctx, request);

  return {
    id: agent.id,
    access: { token: agent.token, mcpUrl: url, expiresAt: agent.expiresAt },
  };
};

/**
 * The agent access of a job the satellite still holds. A cancel while the token
 * was made found no token to end; the heartbeat waits for such a change to the
 * job and fails after it.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {FastifyRequest} request - The lease request
 * @param {{ id: string, leaseToken: string }} job - The leased job
 * @returns {ReturnType<typeof agentAccess>} The token id and the access
 */
const heldAccess = async (ctx, request, job) => {
  const agent = await agentAccess(ctx, request, job.id);
  try {
    await ctx.services.queue.heartbeat(job.id, job.leaseToken);
  } catch (error) {
    await ctx.services.tokens.revoke(agent.id);
    throw error;
  }
  return agent;
};

/**
 * @typedef {{ requestId: string, jobId: string, replayUntil?: number,
 * agentTokenId?: string }} StoredLeaseRequest
 */

/**
 * Revokes the agent token a lost lease response carried, when the same
 * request is repeated for the same job: it is useless to the node.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {{ nodeId: string, requestId?: string, jobId: string }} retry - The
 * node, the repeated request id and the job leased again
 * @returns {Promise<StoredLeaseRequest | undefined>} The matching request
 */
const revokeLostToken = async (ctx, { nodeId, requestId, jobId }) => {
  if (!requestId) {
    return undefined;
  }
  /** @type {StoredLeaseRequest | undefined} */
  const last = await ctx.services.kv.get(LEASE_REQUESTS, nodeId);
  if (last?.requestId !== requestId || last.jobId !== jobId) {
    return undefined;
  }

  if (last.agentTokenId) {
    try {
      await ctx.services.tokens.revoke(last.agentTokenId);
    } catch {
      // Already revoked or expired: nothing to clean up.
    }
  }
  return last;
};

/**
 * How many jobs a satellite may hold. It counts its own runner slots, but
 * not the GitHub runners this primary drives on it, which share its
 * capacity too, so those are taken off here.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {NodeInfo} node - The satellite
 * @param {number | null | undefined} reported - The capacity it asked with
 * @returns {Promise<number | null>} The capacity, null when unlimited
 */
const leaseCapacity = async (ctx, node, reported) => {
  const capacity = reported ?? node.capacity;

  if (capacity === null || capacity === undefined) {
    return null;
  }

  const runners = await ctx.services.runners.slotsInUse(node.id);

  return Math.max(capacity - runners, 0);
};

/** @param {ModuleContext} ctx - Primary
 * @param {Job} job - Leased job
 * @param {Project} project - Job project
 * @returns {Promise<string | undefined>}
 * Issue references and context for the leased work.
 */
const issueContext = async (ctx, job, project) => {
  let issueData;
  if (job.links?.issues.length) {
    try {
      issueData = await ctx.services.issues.context(job, project);
    } catch {
      ctx.log.warn({ jobId: job.id }, 'Could not load satellite issue context');
    }
  }
  return issueData;
};

/** @param {ModuleContext} ctx - Primary
 * @param {Job} job - Leased job
 * @param {Project} project - Job project
 * @returns {Promise<{ context: string; suggestionScope: "person" | "project" | null; issueData: string | undefined; }>} The text the memories are chosen by, and where proposals go.
 */
const readingOf = async (ctx, job, project) => {
  const { memories } = ctx.services;
  const context = await memories.context(job);
  const suggestionScope = await memories.suggestionScope(job);
  const issueData = await issueContext(ctx, job, project);

  return { context, suggestionScope, issueData };
};

/**
 * An older satellite refuses the whole policy of a queue with a setting it does
 * not know, so `jobChecks` stays here. The job's grant says when the shorter
 * list applies.
 *
 * @param {Project} project - The job's project
 * @returns {Project} It, as a satellite gets it
 */
const satelliteProject = project => {
  const providerOverrides = /** @type {Record<string, any>} */ (
    structuredClone(project.providerOverrides)
  );
  delete providerOverrides.mergeQueue?.firstFixModel;
  delete providerOverrides.land?.firstFixModel;
  delete providerOverrides.mergeQueue?.jobChecks;
  delete providerOverrides.land?.jobChecks;
  delete providerOverrides.mergeQueue?.checkReaders;
  delete providerOverrides.land?.checkReaders;

  return { ...project, providerOverrides };
};

/**
 * Reads the rules that go with a leased job, whatever its project.
 *
 * @param {Pick<ModuleContext['services'], 'settings'>} services - The services
 * @returns {Promise<(project: Project) => Record<string, unknown>>} What a
 * lease of a project's job says of the project and its rules
 */
const rulesReader = async ({ settings }) => {
  const defaults = await gitRules(settings);
  const queue = await settings.get('mergeQueue');
  const rules = await rulesToSend(settings);

  return project => {
    const ruled = ruledProject(project, defaults);

    const {
      firstFixModel,
      checkReaders = [],
      allowBaselineFailures,
      pauseOnRedBase,
    } = resolveQueue(queue, project.providerOverrides);
    return {
      ...ruled,
      project: satelliteProject(ruled.project),
      firstFixModel,
      // Sent even without readers, so that a satellite's own never count.
      comparison: { checkReaders, allowBaselineFailures, pauseOnRedBase },
      rules,
    };
  };
};

/**
 * What the node's own row says about the jobs it can run.
 *
 * @param {NodeInfo} node - The satellite
 * @returns {{ labels: string[], noGitHooks: boolean }} Its part of the lease
 */
const nodeAbilities = node => ({
  labels: node.labels,
  // A satellite of an older version does not say, and leases as before.
  noGitHooks: node.stats.agentUser === false,
});

/**
 * The project of a leased job. A job without one is ended: a satellite cannot
 * run it, and keeps its request id until a lease succeeds. Whatever queues a
 * job and `projects.remove` lock the project row, so only older jobs lack one.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {Job | null} job - What was leased
 * @returns {Promise<Project | null>} Its project, or null without a job to run
 */
const leasedProject = async (ctx, job) => {
  if (!job) {
    return null;
  }
  const { projects, queue } = ctx.services;
  const project = await projects.find(job.projectId, { idOnly: true });
  if (!project) {
    await queue.cancel(job.id, {
      by: 'vespiary',
      reason: 'its project was removed',
    });
  }

  return project;
};

/**
 * Leases the next job for a satellite, with its project and agent access.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<Record<string, unknown>>} The job, project and agent
 * access, or `{ job: null }`
 */
const leaseJob = async (ctx, request) => {
  const { services } = ctx;
  const body = validate(leaseBody, request.body, 'body');
  const nodeId = await nodeOf(services, request);
  const node = await services.nodes.get(nodeId);
  assertProtocol(body.protocol);
  if (body.smoke) {
    await smokeLease(ctx, nodeId);
    return { smoke: true };
  }
  const capacity = await leaseCapacity(ctx, node, body.capacity);
  const { satelliteReady, held } = satelliteReadiness(body.pendingTerms);
  /** @type {{ memoryBlocked?: number, cpuBlocked?: true }} */
  const wait = {};
  // Before the lease: a job must not be out before its rules are known.
  const withRules = await rulesReader(services);
  const job = await services.queue.lease({
    nodeId,
    capacity,
    gpuCapacity: body.gpuCapacity,
    cpu: body.cpu,
    memory: body.memory,
    /** @param {number} estimate - Reservation blocked by node headroom */
    memoryBlocked: estimate => {
      wait.memoryBlocked = estimate;
    },
    /** Notes that the node lacks CPU cores. */
    cpuBlocked: () => {
      wait.cpuBlocked = true;
    },
    ...nodeAbilities(node),
    projects: body.projects,
    unavailable: body.unavailable,
    signedOut: body.signedOut,
    providerLimits: body.providerLimits,
    requestId: body.requestId,
    noFileProjects: true,
    satelliteReady,
    pendingTerms: body.pendingTerms,
  });

  const reviews = held.size ? { heldTerms: [...held] } : {};
  const project = await leasedProject(ctx, job);
  if (!job || !project) {
    return { job: null, ...reviews, ...wait };
  }

  const { requestId } = body;

  const last = await revokeLostToken(ctx, { nodeId, requestId, jobId: job.id });
  const agent = await heldAccess(ctx, request, job);

  if (last) {
    // Keep the original replay deadline without overwriting a newer lease.
    await services.kv.compareAndSet(LEASE_REQUESTS, nodeId, last, {
      ...last,
      agentTokenId: agent.id,
    });
  }

  const reading = await readingOf(ctx, job, project);
  return {
    // An earlier attempt left it, and a node has no use for it.
    job: withoutSeenTests(null, job),
    ...reviews,
    ...withRules(project),
    agent: { ...agent.access, ...reading },
    features: [...PRIMARY_FEATURES],
  };
};

/**
 * The jobs a satellite holds.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ jobs: unknown[], features: string[] }>} The leased and
 * running jobs and the primary's features
 */
const leasedJobs = async (ctx, request) => {
  const nodeId = await nodeOf(ctx.services, request);
  const held = await ctx.services.queue.leasedBy(nodeId);
  const jobs = held.map(job => withoutSeenTests(null, job));

  return { jobs, features: [...PRIMARY_FEATURES] };
};

/**
 * Validates a fenced call's body and checks that the caller holds the lease.
 *
 * @template {ZodType<{ jobId: string }>} S
 * @param {ModuleContext} ctx - The module context
 * @param {FastifyRequest} request - The request
 * @param {S} schema - The body schema
 * @returns {Promise<output<S>>} The body
 */
const leasedBody = async (ctx, request, schema) => {
  const body = validate(schema, request.body, 'body');
  const nodeId = await nodeOf(ctx.services, request);

  await assertLeasedBy(ctx.services, { jobId: body.jobId, nodeId });

  return body;
};

/**
 * Extends a satellite's lease.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The new lease expiry
 */
const heartbeat = async (ctx, request) => {
  const body = await leasedBody(ctx, request, leaseRefBody);

  return ctx.services.queue.heartbeat(body.jobId, body.leaseToken);
};

/**
 * What a satellite's job waits for here: its sub-jobs and approvals.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} How many of each are open
 */
const waits = async (ctx, request) => {
  const body = await leasedBody(ctx, request, leaseRefBody);

  return ctx.services.queue.waits(body.jobId, body.leaseToken);
};

/**
 * A satellite only uses the branches of its job: one the job was given, or a
 * name Vespiary makes for it. Another name is left out, not refused, as the job
 * itself can switch its checkout.
 *
 * @param {ModuleContext} ctx - Primary
 * @param {string} jobId - Leased job
 * @param {unknown} branch - What the satellite names
 * @returns {Promise<string|undefined>} The name, if it is the job's
 */
const jobBranchName = async (ctx, jobId, branch) => {
  if (typeof branch !== 'string') {
    return;
  }
  const job = await ctx.services.jobs.get(jobId);
  if (namedForJob(job, branch)) {
    return branch;
  }
  ctx.log.warn({ jobId, branch }, 'ignoring a branch the job does not have');
};

/**
 * Marks a satellite's leased job as running.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The job
 */
const markRunning = async (ctx, request) => {
  const { jobId, leaseToken, ...info } = await leasedBody(
    ctx,
    request,
    runningBody
  );

  const branch = await jobBranchName(ctx, jobId, info.branch);

  const job = await ctx.services.queue.markRunning(jobId, leaseToken, {
    ...info,
    branch,
  });
  return withoutSeenTests(null, job);
};

/**
 * Completes a satellite's job.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The job
 */
const complete = async (ctx, request) => {
  const { jobId, leaseToken, ...result } = await leasedBody(
    ctx,
    request,
    completeBody
  );
  // Only the primary's own runs deliver branches and write files back.
  const {
    pullRequest: _pull,
    sourceWrite: _write,
    sourceWriteError: _writeError,
    ...metadata
  } = result.metadata ?? {};
  const mergeBranch = await jobBranchName(ctx, jobId, metadata.mergeBranch);

  const job = await ctx.services.queue.complete(jobId, leaseToken, {
    ...result,
    metadata: { ...metadata, mergeBranch },
  });
  return withoutSeenTests(null, job);
};

/**
 * Fails a satellite's job.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The job
 */
const fail = async (ctx, request) => {
  const { jobId, leaseToken, ...failure } = await leasedBody(
    ctx,
    request,
    failBody
  );
  const job = await ctx.services.queue.fail(jobId, leaseToken, failure);
  return withoutSeenTests(null, job);
};

/**
 * @param {ModuleContext} ctx - Primary
 * @param {FastifyRequest} request - Satellite usage
 * @returns {Promise<{ ids: string[]; }>}
 * IDs the sender can retire from its usage outbox.
 */
const recordUsage = async (ctx, request) => {
  const { records } = validate(usageBody, request.body, 'body');
  const nodeId = await nodeOf(ctx.services, request);
  const ids = [];
  for (const record of records) {
    // A node's clock is not used. Only a batch tells when a reading was taken.
    const { at: _, ...untimed } = record;
    const id = await ctx.services.usage.recordFromSatellite(
      record.snapshot ? untimed : record,
      nodeId
    );
    ids.push(id);
  }
  return { ids };
};

/**
 * @param {ModuleContext} ctx - Primary
 * @param {FastifyRequest} request - Satellite resource samples
 * @returns {Promise<{ ids: string[]; }>}
 * Sample IDs the sender can retire from its outbox.
 */
const recordSamples = async (ctx, request) => {
  const { records } = validate(samplesBody, request.body, 'body');
  const nodeId = await nodeOf(ctx.services, request);
  const ids = [];
  for (const record of records) {
    if (record.subjectKind === 'job') {
      await assertLeasedBy(ctx.services, { jobId: record.subjectId, nodeId });
    } else if (record.subjectKind !== 'node' || record.subjectId !== nodeId) {
      throw forbidden('a node records samples of itself and its jobs only');
    }
    const id = await ctx.services.samples.record({ ...record, nodeId });
    ids.push(id);
  }
  return { ids };
};

/**
 * @param {ModuleContext} ctx - Primary
 * @param {FastifyRequest} request - A satellite's batch of usage and samples
 * @returns {Promise<{ saved: number }>} How many records were saved
 */
const recordBatch = async (ctx, request) => {
  const batch = validate(recordsBody, request.body, 'body');
  const nodeId = await nodeOf(ctx.services, request);
  // Only the leader runs an orchestrator, and it saves without this route.
  const samples = batch.samples.filter(
    sample => sample.subjectKind !== 'orchestrator'
  );

  return saveRecords(ctx, nodeId, { ...batch, samples });
};

/**
 * The fenced queue calls and the usage and samples collections.
 *
 * @param {RouteSpec<ModuleContext>['preHandler']} node - The `node` token
 * preHandler
 * @returns {RouteSpec<ModuleContext>[]} The routes
 */
export const leaseRoutes = node =>
  /** @type {const} */ ([
    ['POST', '/cluster/lease', leaseJob],
    ['GET', '/cluster/leased', leasedJobs],
    ['POST', '/cluster/heartbeat', heartbeat],
    ['POST', '/cluster/waits', waits],
    ['POST', '/cluster/running', markRunning],
    ['POST', '/cluster/complete', complete],
    ['POST', '/cluster/fail', fail],
    ['POST', '/cluster/usage', recordUsage],
    ['POST', '/cluster/samples', recordSamples],
    ['POST', '/cluster/records', recordBatch],
  ]).map(([method, url, handler]) => ({
    method,
    url,
    preHandler: node,
    handler,
  }));
