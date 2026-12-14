import { z } from "zod";

import { READ_ROLES, requireRead, requireRole } from "../api/auth/guard.js";
import { authOf, validate } from "../api/helpers.js";
import { conflict, forbidden, unauthenticated } from "../core/errors.js";
import { VERSION } from "../core/version.js";
import { LEASE_REQUESTS, RESULT_TEXT_MAX } from "../services/queue.js";
import { sampleSchema } from "../services/samples.js";
import { TOKEN_BINDINGS } from "../services/tokens.js";
import { usageSchema } from "../services/usage.js";
import { clusterView } from "./health.js";

/** @import { FastifyInstance, FastifyRequest } from 'fastify' */
/** @import { ModuleContext } from '../modules.js' */
/** @import { Auth } from '../api/auth/guard.js' */
/** @import { Services } from '../services/index.js' */

const MAX_RECORDS = 500;
const AGENT_TOKEN_SLACK_MS = 30 * 60_000;

const nodeIdSchema = z.string().regex(/^n_[0-9a-z]{4,60}$/, "not a node id");

const joinBody = z.strictObject({
  nodeId: nodeIdSchema,
  name: z.string().trim().min(1).max(64),
  labels: z.array(z.string().min(1).max(64)).max(32).default([]),
  capacity: z.number().int().min(0).max(1000).nullable().default(null),
  version: z.string().min(1).max(64),
  address: z.string().min(1).max(500).nullable().optional(),
});

const leaseBody = z.strictObject({
  // The same id on a retry returns the lease the lost response carried instead of leasing another job.
  requestId: z.string().min(8).max(100).optional(),
  capacity: z.number().int().min(0).max(1000).nullable().optional(),
  labels: z.array(z.string().min(1).max(64)).max(32).optional(),
  projects: z.array(z.string().min(1).max(100)).max(500).optional(),
});

const leaseRef = {
  jobId: z.string().min(1).max(100),
  leaseToken: z.string().min(1).max(200),
};

const runningBody = z.strictObject({
  ...leaseRef,
  pid: z.number().int().min(0).nullable().optional(),
  branch: z.string().min(1).max(200).nullable().optional(),
});

const completeBody = z.strictObject({
  ...leaseRef,
  exitCode: z.number().int().nullable().optional(),
  resultSummary: z.string().max(4000).nullable().optional(),
  resultText: z.string().max(RESULT_TEXT_MAX).nullable().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

const failBody = z.strictObject({
  ...leaseRef,
  error: z.string().min(1).max(4000),
  retryable: z.boolean().optional(),
  exitCode: z.number().int().nullable().optional(),
});

const usageBody = z.strictObject({ records: z.array(usageSchema).min(1).max(MAX_RECORDS) });
const samplesBody = z.strictObject({ records: z.array(sampleSchema).min(1).max(MAX_RECORDS) });

const nodeBody = z.strictObject({ stats: z.record(z.string(), z.unknown()).optional() });

/**
 * Node id a `node` token stands for: a `node:<id>` scope set at creation, or the binding recorded on its first join.
 * @param {Services} services
 * @param {Auth} auth
 * @returns {Promise<string | null>}
 */
export async function boundNode(services, auth) {
  if (auth.scope?.startsWith("node:")) return auth.scope.slice(5);
  if (!auth.tokenId) return null;
  const bound = await services.kv.get(TOKEN_BINDINGS, auth.tokenId);
  return typeof bound === "string" ? bound : null;
}

/**
 * Another live token that already stands for this node id: its `node:<id>` scope, or its binding. A revoked or expired
 * token gives the id up, so a satellite can move to a new token.
 * @param {Services} services
 * @param {string} nodeId
 * @param {string | null} tokenId  the joining token
 * @param {number} now
 * @returns {Promise<string | null>} the other token's id
 */
async function nodeOwner(services, nodeId, tokenId, now) {
  const tokens = await services.tokens.list();
  for (const token of tokens) {
    if (token.role !== "node" || token.id === tokenId) continue;
    if (token.expiresAt !== null && token.expiresAt <= now) continue;
    if (token.scope === `node:${nodeId}`) return token.id;
    const bound = await services.kv.get(TOKEN_BINDINGS, token.id);
    if (bound === nodeId) return token.id;
  }
  return null;
}

/**
 * Satellite-facing routes (`node` role, only on standalone/member nodes) plus a read-only cluster overview.
 * @param {FastifyInstance} app
 * @param {ModuleContext} ctx
 */
export async function registerClusterRoutes(app, ctx) {
  const { services, config } = ctx;

  /** @param {FastifyRequest} request */
  const requireNode = async (request) => {
    const auth = request.auth;
    if (!auth) throw unauthenticated("authentication required");
    if (auth.role !== "node") throw forbidden("cluster routes need a node token");
    if (config.cluster.mode === "satellite") throw forbidden("a satellite does not serve other nodes");
  };

  /**
   * @param {FastifyRequest} request
   * @returns {Promise<string>}
   */
  const nodeOf = async (request) => {
    const nodeId = await boundNode(services, authOf(request));
    if (!nodeId) throw forbidden("this node token has not joined the cluster yet (POST /cluster/join)");
    await services.nodes.get(nodeId);
    return nodeId;
  };

  /**
   * @param {string} jobId
   * @param {string} nodeId
   */
  const assertLeasedBy = async (jobId, nodeId) => {
    const job = await services.jobs.get(jobId);
    if (job.leaseNode !== nodeId) throw conflict(`job ${jobId} is not leased by this node`);
  };

  /** @param {FastifyRequest} request */
  const mcpUrl = async (request) => {
    const instance = await services.settings.get("instance");
    if (instance.publicUrl) return new URL("/mcp", instance.publicUrl).href;
    return `${request.protocol}://${request.host}/mcp`;
  };

  const primaryInfo = async () => {
    const instance = await services.settings.get("instance");
    return {
      instance: instance.name,
      version: VERSION,
      nodeId: ctx.nodeId,
      mode: config.cluster.mode,
      leader: ctx.isLeader(),
    };
  };

  app.get("/cluster/status", { preHandler: requireRead() }, async () => {
    const view = await clusterView(ctx);
    return { mode: config.cluster.mode, nodeId: ctx.nodeId, ...view };
  });

  app.get("/cluster/info", { preHandler: requireRole("node", ...READ_ROLES) }, async (request) => {
    const auth = authOf(request);
    const info = await primaryInfo();
    let bound = null;
    if (auth.role === "node") bound = await boundNode(services, auth);
    return { ...info, role: auth.role, boundNode: bound };
  });

  app.post("/cluster/join", { preHandler: requireNode }, async (request) => {
    const body = validate(joinBody, request.body, "body");
    const auth = authOf(request);
    const bound = await boundNode(services, auth);
    if (bound && bound !== body.nodeId) throw conflict(`this node token is bound to node ${bound}`);
    const existing = await services.nodes.list();
    const clash = existing.find((node) => node.id === body.nodeId && node.role !== "satellite");
    if (clash) throw conflict(`node ${body.nodeId} is a ${clash.role} node, not a satellite`);
    if (!bound) {
      const owner = await nodeOwner(services, body.nodeId, auth.tokenId ?? null, ctx.clock.now());
      if (owner) throw conflict(`node ${body.nodeId} belongs to another node token (${owner}); revoke it first`);
    }
    if (!bound && auth.tokenId) await services.kv.set(TOKEN_BINDINGS, auth.tokenId, body.nodeId);
    const node = await services.nodes.register({
      id: body.nodeId,
      name: body.name,
      address: body.address ?? request.ip ?? null,
      role: "satellite",
      labels: body.labels,
      capacity: body.capacity,
      version: body.version,
    });
    await services.audit.record({
      actor: auth.actor,
      via: auth.via,
      action: "cluster.join",
      target: node.id,
      data: { name: node.name, labels: node.labels, capacity: node.capacity, version: node.version },
    });
    const info = await primaryInfo();
    return { node, primary: { ...info, boundNode: node.id } };
  });

  app.post("/cluster/node", { preHandler: requireNode }, async (request) => {
    const body = validate(nodeBody, request.body, "body");
    const nodeId = await nodeOf(request);
    await services.nodes.heartbeat(nodeId, body.stats === undefined ? {} : { stats: body.stats });
    const node = await services.nodes.get(nodeId);
    return { draining: node.draining };
  });

  /**
   * @param {FastifyRequest} request
   * @param {string} jobId
   */
  const agentAccess = async (request, jobId) => {
    const swarm = await services.settings.get("swarm");
    const agent = await services.tokens.create({
      label: `job ${jobId}`,
      role: "agent",
      ttl: swarm.jobTimeoutMin * 60_000 + AGENT_TOKEN_SLACK_MS,
      scope: `job:${jobId}`,
    });
    const url = await mcpUrl(request);
    return { id: agent.id, access: { token: agent.token, mcpUrl: url, expiresAt: agent.expiresAt } };
  };

  app.post("/cluster/lease", { preHandler: requireNode }, async (request) => {
    const body = validate(leaseBody, request.body, "body");
    const nodeId = await nodeOf(request);
    const node = await services.nodes.get(nodeId);
    const job = await services.queue.lease({
      nodeId,
      capacity: body.capacity ?? node.capacity,
      labels: node.labels,
      projects: body.projects,
      requestId: body.requestId,
    });
    if (!job) return { job: null };
    const project = await services.projects.get(job.projectId);
    if (body.requestId) {
      const last = /** @type {{ requestId: string, jobId: string, agentTokenId?: string } | undefined} */ (
        await services.kv.get(LEASE_REQUESTS, nodeId)
      );
      // A repeated request: the token that went out with the lost response is useless to the node.
      const lost = last?.requestId === body.requestId && last.jobId === job.id ? last.agentTokenId : undefined;
      if (lost) await services.tokens.revoke(lost).catch(() => {});
    }
    const agent = await agentAccess(request, job.id);
    if (body.requestId) {
      await services.kv.set(LEASE_REQUESTS, nodeId, {
        requestId: body.requestId,
        jobId: job.id,
        agentTokenId: agent.id,
      });
    }
    return { job, project, agent: agent.access };
  });

  app.get("/cluster/leased", { preHandler: requireNode }, async (request) => {
    const nodeId = await nodeOf(request);
    const jobs = await services.queue.leasedBy(nodeId);
    return { jobs };
  });

  app.post("/cluster/heartbeat", { preHandler: requireNode }, async (request) => {
    const body = validate(z.strictObject(leaseRef), request.body, "body");
    const nodeId = await nodeOf(request);
    await assertLeasedBy(body.jobId, nodeId);
    return services.queue.heartbeat(body.jobId, body.leaseToken);
  });

  app.post("/cluster/running", { preHandler: requireNode }, async (request) => {
    const { jobId, leaseToken, ...info } = validate(runningBody, request.body, "body");
    const nodeId = await nodeOf(request);
    await assertLeasedBy(jobId, nodeId);
    return services.queue.markRunning(jobId, leaseToken, info);
  });

  app.post("/cluster/complete", { preHandler: requireNode }, async (request) => {
    const { jobId, leaseToken, ...result } = validate(completeBody, request.body, "body");
    const nodeId = await nodeOf(request);
    await assertLeasedBy(jobId, nodeId);
    const job = await services.queue.complete(jobId, leaseToken, result);
    await services.tokens.revokeScope(`job:${jobId}`);
    return job;
  });

  app.post("/cluster/fail", { preHandler: requireNode }, async (request) => {
    const { jobId, leaseToken, ...failure } = validate(failBody, request.body, "body");
    const nodeId = await nodeOf(request);
    await assertLeasedBy(jobId, nodeId);
    const job = await services.queue.fail(jobId, leaseToken, failure);
    await services.tokens.revokeScope(`job:${jobId}`);
    return job;
  });

  app.post("/cluster/usage", { preHandler: requireNode }, async (request) => {
    const { records } = validate(usageBody, request.body, "body");
    const nodeId = await nodeOf(request);
    /** @type {string[]} */
    const ids = [];
    for (const record of records) {
      const id = await services.usage.record({ ...record, nodeId });
      ids.push(id);
    }
    return { ids };
  });

  app.post("/cluster/samples", { preHandler: requireNode }, async (request) => {
    const { records } = validate(samplesBody, request.body, "body");
    const nodeId = await nodeOf(request);
    /** @type {string[]} */
    const ids = [];
    for (const record of records) {
      const id = await services.samples.record({ ...record, nodeId });
      ids.push(id);
    }
    return { ids };
  });
}
