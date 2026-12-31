import { authOf } from '#api/auth/caller.mjs';
import {
  conflict,
  forbidden,
  TOKEN_REFUSED,
  unauthenticated,
} from '#core/errors.mjs';
import { TOKEN_BINDINGS } from '#services/constants.mjs';

/** @import { FastifyRequest } from 'fastify' */
/** @import { Auth } from '#api/types.d.ts' */
/** @import { Job, Services } from '#services/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */

/**
 * The node id a `node` token stands for: a `node:<id>` scope set at
 * creation, or the binding recorded on its first join.
 *
 * @param {Services} services - The service layer
 * @param {Auth} auth - The caller
 * @returns {Promise<string | null>} The node id, or null when unbound
 */
export const boundNode = async (services, auth) => {
  if (auth.scope?.startsWith('node:')) {
    return auth.scope.slice(5);
  }

  if (!auth.tokenId) {
    return null;
  }

  const bound = await services.kv.get(TOKEN_BINDINGS, auth.tokenId);

  return typeof bound === 'string' ? bound : null;
};

/**
 * Another live token that already stands for this node id: its `node:<id>`
 * scope, or its binding. A revoked or expired token gives the id up, so a
 * satellite can move to a new token.
 *
 * @param {Pick<Services, 'tokens' | 'kv'>} services - The tokens and their
 * bindings
 * @param {{ nodeId: string, tokenId: string | null, now: number }} claim - The
 * node id, the joining token and the current time
 * @returns {Promise<string | null>} The other token's id, or null
 */
export const nodeOwner = async (services, { nodeId, tokenId, now }) => {
  const tokens = await services.tokens.list();
  const live = tokens.filter(
    token =>
      token.role === 'node' &&
      token.id !== tokenId &&
      (token.expiresAt === null || token.expiresAt > now)
  );

  for (const token of live) {
    if (token.scope === `node:${nodeId}`) {
      return token.id;
    }

    const bound = await services.kv.get(TOKEN_BINDINGS, token.id);

    if (bound === nodeId) {
      return token.id;
    }
  }

  return null;
};

/**
 * A preHandler for the satellite-facing routes: a `node` token, on a node
 * that serves satellites.
 *
 * @param {ModuleContext['config']} config - The bootstrap configuration
 * @returns {(request: FastifyRequest) => Promise<void>} The preHandler
 */
export const requireNode = config => async request => {
  const auth = request.auth;

  if (!auth) {
    throw unauthenticated('authentication required');
  }

  if (auth.role !== 'node') {
    throw forbidden('cluster routes need a node token');
  }

  if (config.cluster.mode === 'satellite') {
    throw forbidden('a satellite does not serve other nodes');
  }
};

/**
 * Refuses a node token that ended after its request was let in: the body may
 * have taken a while to arrive.
 *
 * @param {Services} services - The service layer
 * @param {Auth} auth - The caller
 * @returns {Promise<void>}
 */
export const assertNodeToken = async (services, { tokenId }) => {
  const token = await services.tokens.lookup(tokenId ?? '');

  if (!token) {
    throw unauthenticated(TOKEN_REFUSED);
  }
};

/**
 * The registered node a joined `node` token stands for.
 *
 * @param {Services} services - The service layer
 * @param {FastifyRequest} request - The satellite's request
 * @returns {Promise<string>} The node id
 */
export const nodeOf = async (services, request) => {
  const auth = authOf(request);

  await assertNodeToken(services, auth);

  const nodeId = await boundNode(services, auth);

  if (!nodeId) {
    throw forbidden(
      'this node token has not joined the cluster yet (POST /cluster/join)'
    );
  }

  await services.nodes.get(nodeId);

  return nodeId;
};

/**
 * Throws unless a job is leased by a node.
 *
 * @param {Services} services - The service layer
 * @param {{ jobId: string, nodeId: string }} lease - The job and the node
 * @returns {Promise<Job>} The job
 */
export const assertLeasedBy = async (services, { jobId, nodeId }) => {
  const job = await services.jobs.get(jobId);

  if (job.leaseNode !== nodeId || !['leased', 'running'].includes(job.state)) {
    throw conflict(`job ${jobId} is not leased by this node`);
  }

  return job;
};
