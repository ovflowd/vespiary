import { audit } from '#api/audit.mjs';
import { authOf } from '#api/auth/caller.mjs';
import { requireRead, requireRole } from '#api/auth/guard.mjs';
import { READ_ROLES } from '#api/constants.mjs';
import { validate } from '#api/validation.mjs';
import { conflict } from '#core/errors.mjs';
import { VERSION } from '#core/version.mjs';
import { TOKEN_BINDINGS, TOKEN_PLATFORMS } from '#services/constants.mjs';

import { boundNode, nodeOf, nodeOwner } from './binding.mjs';
import { PRIMARY_FEATURES } from './constants.mjs';
import { clusterView } from './health.mjs';
import { datePool } from './pool-reading.mjs';
import { joinBody, nodeBody } from './schemas.mjs';
import { getTunnelHub } from './tunnel/hub.mjs';

/** @import { FastifyRequest } from 'fastify' */
/** @import { Auth, RouteSpec } from '#api/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { PrimaryInfo } from './types.d.ts' */

/**
 * What a satellite learns about this node.
 *
 * @param {ModuleContext} ctx - The module context
 * @returns {Promise<Omit<PrimaryInfo, 'boundNode'>>} The instance, version,
 * node id, mode and leadership
 */
const primaryInfo = async ctx => {
  const instance = await ctx.services.settings.get('instance');

  return {
    instance: instance.name,
    version: VERSION,
    nodeId: ctx.nodeId,
    mode: ctx.config.cluster.mode,
    leader: ctx.isLeader(),
    features: [...PRIMARY_FEATURES],
  };
};

/**
 * The read-only cluster overview.
 *
 * @param {ModuleContext} ctx - The module context
 * @returns {Promise<Record<string, unknown>>} The mode, this node and every
 * node's health, with each satellite's tunnel
 */
const clusterStatus = async ctx => {
  const view = await clusterView(ctx);
  const hub = getTunnelHub(ctx);
  const nodes = view.nodes.map(node =>
    hub && node.role === 'satellite'
      ? { ...node, tunnel: hub.info(node.id) }
      : node
  );

  return { mode: ctx.config.cluster.mode, nodeId: ctx.nodeId, ...view, nodes };
};

/**
 * This node's info for a caller, with the node a `node` token is bound to.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<PrimaryInfo & { role: string }>} The info
 */
const clusterInfo = async (ctx, request) => {
  const auth = authOf(request);
  const info = await primaryInfo(ctx);
  let bound = null;

  if (auth.role === 'node') {
    bound = await boundNode(ctx.services, auth);
  }

  return { ...info, role: auth.role, boundNode: bound };
};

/**
 * Throws unless a node id is free for this token: not another kind of node,
 * not bound to another live token.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {{ nodeId: string, tokenId: string | null, bound: string | null }}
 * claim - The node id, the joining token and its current binding
 * @returns {Promise<void>}
 */
const assertJoinable = async (ctx, { nodeId, tokenId, bound }) => {
  if (bound && bound !== nodeId) {
    throw conflict(`this node token is bound to node ${bound}`);
  }

  const existing = await ctx.services.nodes.list();
  const clash = existing.find(
    node => node.id === nodeId && node.role !== 'satellite'
  );

  if (clash) {
    throw conflict(`node ${nodeId} is a ${clash.role} node, not a satellite`);
  }

  if (bound) {
    return;
  }

  const owner = await nodeOwner(ctx.services, {
    nodeId,
    tokenId,
    now: ctx.clock.now(),
  });

  if (owner) {
    throw conflict(
      `node ${nodeId} belongs to another node token (${owner}); revoke it first`
    );
  }
};

/**
 * The platform a satellite joins as. The primary leases by it (a Mac gets
 * local-model jobs only), and a job on a Mac runs as the daemon's user and can
 * read the node token, so the token's later word cannot change it: the first
 * platform a token joins with stays the token's, even after `nodes rm`, and a
 * token without one yet takes its node's. A join that reports another
 * platform is refused and audited; one that reports none gets the token's.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {{ auth: Auth, body: { nodeId: string, platform?: string | null } }}
 * join - The caller and the join it asked for
 * @returns {Promise<string | null>} The platform, or null while no join of
 * the token or the node reported one
 */
const joinPlatform = async (ctx, { auth, body }) => {
  const { services } = ctx;
  const tokenId = auth.tokenId ?? null;
  /** @type {unknown} */
  let pinned;

  if (tokenId) {
    pinned = await services.kv.get(TOKEN_PLATFORMS, tokenId);
  }

  const nodes = await services.nodes.list();
  const known =
    typeof pinned === 'string'
      ? pinned
      : (nodes.find(node => node.id === body.nodeId)?.platform ?? null);
  const reported = body.platform ?? null;

  if (known && reported && known !== reported) {
    const reason = `node ${body.nodeId} joined as ${known}, not ${reported}: to move it to another platform, revoke its node token, remove it (vespiary nodes rm ${body.nodeId}) and join with a new token`;

    await services.audit.record({
      actor: auth.actor,
      via: auth.via,
      action: 'cluster.join.refused',
      target: body.nodeId,
      data: { platform: reported, reason },
    });

    throw conflict(reason);
  }

  const platform = known ?? reported;

  if (tokenId && platform && pinned !== platform) {
    await services.kv.set(TOKEN_PLATFORMS, tokenId, platform);
  }

  return platform;
};

/**
 * Registers a satellite and binds its token to the node id and platform.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ node: unknown, primary: PrimaryInfo }>} The node row and
 * this node's info
 */
const joinCluster = async (ctx, request) => {
  const { services } = ctx;
  const body = validate(joinBody, request.body, 'body');
  const auth = authOf(request);
  const tokenId = auth.tokenId ?? null;
  const bound = await boundNode(services, auth);

  await assertJoinable(ctx, { nodeId: body.nodeId, tokenId, bound });

  const platform = await joinPlatform(ctx, { auth, body });

  if (!bound && tokenId) {
    await services.kv.set(TOKEN_BINDINGS, tokenId, body.nodeId);
  }

  const node = await services.nodes.register({
    id: body.nodeId,
    name: body.name,
    nameFromHost: body.nameFromHost,
    address: body.address ?? request.ip ?? null,
    role: 'satellite',
    labels: body.labels,
    capacity: body.capacity,
    version: body.version,
    platform,
    capabilities: body.capabilities ?? null,
  });

  await audit(services, request, {
    action: 'cluster.join',
    target: node.id,
    data: {
      name: node.name,
      ...(node.name === body.name ? {} : { askedName: body.name }),
      labels: node.labels,
      capacity: node.capacity,
      capabilities: node.capabilities,
      platform: node.platform,
      version: node.version,
    },
  });

  const info = await primaryInfo(ctx);

  return { node, primary: { ...info, boundNode: node.id } };
};

/**
 * A satellite's liveness heartbeat, with its host stats.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ draining: boolean, capabilities: string[], features: string[] }>}
 * Whether the node should drain, what it does, and what this primary serves
 */
const nodeHeartbeat = async (ctx, request) => {
  const body = validate(nodeBody, request.body, 'body');
  const nodeId = await nodeOf(ctx.services, request);

  const last = await ctx.services.nodes.get(nodeId);
  const stats =
    body.stats && datePool(body.stats, last.stats.pool, ctx.clock.now());
  await ctx.services.nodes.heartbeat(nodeId, { stats });

  const node = await ctx.services.nodes.get(nodeId);

  return {
    draining: node.draining,
    capabilities: node.capabilities,
    features: [...PRIMARY_FEATURES],
  };
};

/**
 * The overview, info, join and heartbeat routes.
 *
 * @param {RouteSpec<ModuleContext>['preHandler']} node - The `node` token
 * preHandler
 * @returns {RouteSpec<ModuleContext>[]} The routes
 */
export const joinRoutes = node => [
  {
    method: 'GET',
    url: '/cluster/status',
    preHandler: requireRead(),
    handler: clusterStatus,
  },
  {
    method: 'GET',
    url: '/cluster/info',
    preHandler: requireRole('node', ...READ_ROLES),
    handler: clusterInfo,
  },
  {
    method: 'POST',
    url: '/cluster/join',
    preHandler: node,
    handler: joinCluster,
  },
  {
    method: 'POST',
    url: '/cluster/node',
    preHandler: node,
    handler: nodeHeartbeat,
  },
];
