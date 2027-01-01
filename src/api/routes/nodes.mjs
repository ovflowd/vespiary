import { KV_NODE_LIMITS } from '#config/node-limits.mjs';
import { capabilityChangeSchema, labelChangeSchema } from '#services/nodes.mjs';

import { audit } from '../audit.mjs';
import { actorOf } from '../auth/caller.mjs';
import {
  requireAdmin,
  requireEverywhere,
  requireRead,
} from '../auth/guard.mjs';
import { mountRoutes } from '../mount-routes.mjs';
import { samplesQuery } from '../query-schemas.mjs';
import { idParams, validate } from '../validation.mjs';
import { JOIN_ROUTES } from './node-join.mjs';
import { NODE_LIMIT_ROUTES } from './node-limits.mjs';

/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import { SensitiveAction } from '#access/sensitive.mjs' */
/** @import { RouteContext, RouteSpec } from '../types.d.ts' */

/**
 * Lists cluster nodes with the number of jobs each runs.
 *
 * @param {RouteContext} ctx - The route context
 * @returns {Promise<{ nodes: unknown[] }>} The nodes
 */
const listNodes = async ctx => {
  const nodes = await ctx.services.nodes.list();
  const held = await ctx.services.nodes.held();

  return {
    nodes: nodes.map(node => ({ ...node, running: held.get(node.id) ?? 0 })),
  };
};

/**
 * A node with its health, for readers.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The node
 */
const getNode = (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');

  return ctx.services.nodes.get(id);
};

/**
 * A node's resource samples.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ samples: unknown[] }>} The samples
 */
const getSamples = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const query = validate(samplesQuery, request.query, 'query');
  const samples = await ctx.services.samples.list({
    subjectKind: 'node',
    subjectId: id,
    ...query,
  });

  return { samples };
};

/**
 * A handler that starts or stops draining a node.
 *
 * @param {'drain' | 'undrain'} action - What to do
 * @returns {RouteSpec['handler']} The handler
 */
const setDraining = action =>
  async function drainHandler(ctx, request) {
    const { id } = validate(idParams, request.params, 'params');
    const node = await ctx.services.nodes.setDraining(
      id,
      action === 'drain',
      actorOf(request)
    );

    await audit(ctx.services, request, {
      action: `node.${action}`,
      target: id,
    });

    return node;
  };

/**
 * Switches a node's capabilities on or off (admin only) and audits the
 * change.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The node
 */
const setCapabilities = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const change = validate(capabilityChangeSchema, request.body, 'body');
  const node = await ctx.services.nodes.setCapabilities(
    id,
    change,
    actorOf(request)
  );

  await audit(ctx.services, request, {
    action: 'node.capabilities',
    target: id,
    data: { ...change, capabilities: node.capabilities },
  });

  return node;
};

/**
 * Labels decide which jobs and Git logins a satellite gets.
 *
 * @param {RouteContext} _ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {SensitiveAction} The action
 */
const relabels = (_ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');

  return { line: 'commands', sentence: `Change the labels of the node ${id}` };
};

/**
 * Sets a satellite's labels (admin only) and audits the change.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The node
 */
const setLabels = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const change = validate(labelChangeSchema, request.body, 'body');
  const node = await ctx.services.nodes.setLabels(id, change);

  await audit(ctx.services, request, {
    action: 'node.labels',
    target: id,
    data: { labels: node.labels },
  });

  return node;
};

/**
 * Removes a node from the cluster (admin only) and audits it with how many
 * tokens ended.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<void>}
 */
const removeNode = async (ctx, request, reply) => {
  const { id } = validate(idParams, request.params, 'params');

  const tokens = await ctx.services.nodes.remove(id, actorOf(request));
  // A node that joins again under this id starts with its own limits.
  await ctx.services.kv.delete(KV_NODE_LIMITS, id);
  await audit(ctx.services, request, {
    action: 'node.remove',
    target: id,
    // The audit log masks any value whose key contains "token".
    data: { accessRevoked: tokens },
  });

  reply.status(204);
};

/** @type {RouteSpec[]} */
const ROUTES = [
  {
    method: 'GET',
    url: '/nodes',
    preHandler: requireRead(),
    handler: listNodes,
  },
  {
    method: 'GET',
    url: '/nodes/:id',
    preHandler: requireRead(),
    handler: getNode,
  },
  {
    method: 'GET',
    url: '/nodes/:id/samples',
    preHandler: requireRead(),
    handler: getSamples,
  },
  {
    method: 'POST',
    url: '/nodes/:id/drain',
    preHandler: requireEverywhere('operate'),
    handler: setDraining('drain'),
  },
  {
    method: 'POST',
    url: '/nodes/:id/undrain',
    preHandler: requireEverywhere('operate'),
    handler: setDraining('undrain'),
  },
  {
    method: 'PATCH',
    url: '/nodes/:id/capabilities',
    preHandler: requireAdmin(),
    handler: setCapabilities,
  },
  {
    method: 'PATCH',
    url: '/nodes/:id/labels',
    preHandler: requireAdmin(),
    sensitive: { lines: ['commands'], action: relabels },
    handler: setLabels,
  },
  {
    method: 'DELETE',
    url: '/nodes/:id',
    preHandler: requireAdmin(),
    handler: removeNode,
  },
  ...NODE_LIMIT_ROUTES,
  ...JOIN_ROUTES,
];

/**
 * Cluster nodes: reads, samples, draining, capabilities, labels, limits,
 * removal, and the tokens new nodes join with.
 *
 * @param {FastifyInstance} app - The /api/v1 scope
 * @param {RouteContext} ctx - The route context
 * @returns {Promise<void>}
 */
export const registerNodeRoutes = async (app, ctx) => {
  mountRoutes(app, ctx, ROUTES);
};
