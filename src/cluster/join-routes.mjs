import { audit } from '#api/audit.mjs';
import { authOf } from '#api/auth/caller.mjs';
import { requireRead, requireRole } from '#api/auth/guard.mjs';
import { READ_ROLES } from '#api/constants.mjs';
import { validate } from '#api/validation.mjs';
import { ownBuild } from '#core/build.mjs';
import { conflict } from '#core/errors.mjs';
import { VERSION } from '#core/version.mjs';
import { storedLimits } from '#executor/node-limits.mjs';
import { accountsToSend } from '#providers/node-accounts.mjs';
import { TOKEN_PLATFORMS } from '#services/constants.mjs';

import { assertNodeToken, boundNode, nodeOf, nodeOwner } from './binding.mjs';
import { PRIMARY_FEATURES } from './constants.mjs';
import { forwardOf, forwardViews } from './forward-state.mjs';
import { clusterView } from './health.mjs';
import { datePool } from './pool-reading.mjs';
import { primaryRules, rulesState, rulesToSend } from './primary-rules.mjs';
import { joinBody, nodeBody, swapBody } from './schemas.mjs';
import { getTunnelHub } from './tunnel/hub.mjs';

/** @import { FastifyReply, FastifyRequest } from 'fastify' */
/** @import { Auth, RouteSpec } from '#api/types.d.ts' */
/** @import { AccountsAnswer } from '#providers/primary-accounts.mjs' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { NodeLimits } from '#config/node-limits.mjs' */
/** @import { PrimaryRules } from './rules-types.d.ts' */
/** @import { PrimaryInfo } from './types.d.ts' */

/**
 * What a satellite learns about this node.
 *
 * @param {ModuleContext} ctx - The module context
 * @returns {Promise<Omit<PrimaryInfo, 'boundNode'>>} The instance, version,
 * build, node id, mode and leadership
 */
const primaryInfo = async ctx => {
  const instance = await ctx.services.settings.get('instance');
  const build = await ownBuild();

  return {
    instance: instance.name,
    version: VERSION,
    build,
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
 * node's health, with each satellite's tunnel and the SSH connection to it, or
 * on a satellite the rules it has from its primary and why it could not apply
 * the last ones
 */
const clusterStatus = async ctx => {
  const view = await clusterView(ctx);
  const hub = getTunnelHub(ctx);
  const rules = await primaryRules(ctx);
  const forwards = await forwardViews(ctx);
  const nodes = view.nodes.map(node => {
    if (node.role !== 'satellite') {
      return node;
    }

    return {
      ...node,
      ...(hub && { tunnel: hub.info(node.id) }),
      ...forwardOf(forwards, node.id),
      ...(node.id === ctx.nodeId && {
        primaryRules: rules,
        stats: { ...node.stats, rulesProblem: rulesState(ctx).problem },
      }),
    };
  });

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
 * platform a token joins with stays the token's, and a token without one yet
 * takes its node's. A join that reports another platform is refused and
 * audited; one that reports none gets the token's.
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
    const reason = `node ${body.nodeId} joined as ${known}, not ${reported}: to move it to another platform, remove it (vespiary nodes rm ${body.nodeId}) and join with a new token`;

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
 * Swaps the join code a machine calls with for the token it keeps. Any other
 * `node` token is the machine's own already.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<{ token: string | null }>} The new token, or null to keep
 * the one it has
 */
const swapJoinCode = async ({ services }, request, reply) => {
  validate(swapBody, request.body, 'body');

  const code = authOf(request).tokenId ?? '';
  const created = await services.joinCodes.swap(code);

  if (created) {
    await audit(services, request, {
      action: 'token.create',
      target: created.id,
      data: {
        label: created.label,
        role: created.role,
        code,
        address: request.ip ?? null,
      },
    });
  }

  reply.header('cache-control', 'no-store');

  return { token: created?.token ?? null };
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

  await assertNodeToken(services, auth);

  const bound = await boundNode(services, auth);

  const claim = { nodeId: body.nodeId, tokenId, bound };
  await assertJoinable(ctx, claim);

  const platform = await joinPlatform(ctx, { auth, body });

  // Also when bound: a member that knew no join codes may have done that, and
  // left the code's day on the token.
  if (tokenId) {
    await services.joinCodes.bind(tokenId, body.nodeId, () =>
      assertJoinable(ctx, claim)
    );
  }

  const node = await services.nodes.register(
    {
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
    },
    { tokenId }
  );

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
 * @returns {Promise<{ draining: boolean, capabilities: string[], features: string[], rules: PrimaryRules, accounts: AccountsAnswer, limits: NodeLimits }>}
 * Whether the node should drain, what it does, what this primary serves, the
 * rules it sets for the node's jobs, how it has the accounts reported and what
 * its dashboard set for the node
 */
const nodeHeartbeat = async (ctx, request) => {
  const body = validate(nodeBody, request.body, 'body');
  const nodeId = await nodeOf(ctx.services, request);

  const last = await ctx.services.nodes.get(nodeId);
  const stats =
    body.stats && datePool(body.stats, last.stats.pool, ctx.clock.now());
  await ctx.services.nodes.heartbeat(nodeId, { stats });

  const node = await ctx.services.nodes.get(nodeId);
  const rules = await rulesToSend(ctx.services.settings);
  const accounts = await accountsToSend(ctx, body.stats?.logins);
  const limits = await storedLimits(ctx.services, nodeId);

  return {
    draining: node.draining,
    capabilities: node.capabilities,
    features: [...PRIMARY_FEATURES],
    rules,
    accounts,
    limits,
  };
};

/**
 * The overview, info, join code, join and heartbeat routes.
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
    url: '/cluster/node-token',
    preHandler: node,
    handler: swapJoinCode,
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
