import { shown } from '#access/sensitive.mjs';
import {
  KV_NODE_LIMITS,
  limitsProblem,
  nodeLimitsSchema,
} from '#config/node-limits.mjs';
import { conflict, invalid } from '#core/errors.mjs';
import { storedLimits } from '#executor/node-limits.mjs';

import { audit } from '../audit.mjs';
import { requireAdmin, requireRead } from '../auth/guard.mjs';
import { idParams, validate } from '../validation.mjs';

/** @import { FastifyRequest } from 'fastify' */
/** @import { SensitiveAction } from '#access/sensitive.mjs' */
/** @import { NodeLimits } from '#config/node-limits.mjs' */
/** @import { NodeInfo } from '#services/types.d.ts' */
/** @import { RouteContext, RouteSpec } from '../types.d.ts' */

/**
 * @param {string} nodeId - The node
 * @param {NodeInfo} node - Its row
 * @param {NodeLimits} values - What the dashboard set for it
 * @returns {{ nodeId: string, values: NodeLimits, report: unknown }} The
 * answer of both routes
 */
const view = (nodeId, node, values) => ({
  nodeId,
  values,
  report: node.stats.nodeLimits ?? null,
});

/**
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<ReturnType<typeof view>>} What the dashboard set for the
 * node, and what the node says it runs with
 */
const getLimits = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const node = await ctx.services.nodes.get(id);
  const values = await storedLimits(ctx.services, id);

  return view(id, node, values);
};

/**
 * Changing what a node may take of its machine asks for a passkey.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<SensitiveAction>} The action
 */
const changes = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const values = validate(nodeLimitsSchema, request.body, 'body');
  const { name } = await ctx.services.nodes.get(id);
  const clears = Object.keys(values).length === 0;

  return {
    line: 'limits',
    sentence: clears
      ? `Set the node ${shown(name)} back to its own job and memory limits`
      : `Change the job and memory limits of the node ${shown(name)}`,
  };
};

/**
 * Refuses what the node cannot take, as far as the primary can tell.
 *
 * @param {NodeInfo} node - The node
 * @param {NodeLimits} values - What to set
 * @returns {void}
 */
const assertTakes = (node, values) => {
  if (Object.keys(values).length === 0) {
    return;
  }

  if (!node.stats.nodeLimits) {
    throw conflict(
      `Update ${node.name} first: its version does not take these from the dashboard`
    );
  }

  const stats = /** @type {Record<string, any>} */ (node.stats);

  if (values.tasksMax && stats.nodeLimits.isolated) {
    throw invalid(
      `The installed service sets the processes per job on ${node.name}.`
    );
  }

  const problem = limitsProblem(values, {
    memory: stats.memory?.total,
    cpus: stats.cpu?.cores,
  });

  if (problem) {
    throw invalid(problem);
  }
};

/**
 * Replaces what the dashboard set for a node: a value left out goes back to
 * the node's own. The node applies it without a restart, a satellite with its
 * next heartbeat.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<ReturnType<typeof view>>} What is now set
 */
const setLimits = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const values = validate(nodeLimitsSchema, request.body, 'body');
  const { kv, nodes } = ctx.services;

  // The next heartbeat would put the primary's values back.
  if (ctx.config.cluster.mode === 'satellite') {
    throw conflict("Set a satellite's limits in the primary's dashboard");
  }

  const node = await nodes.get(id);
  assertTakes(node, values);

  const before = await storedLimits(ctx.services, id);

  if (Object.keys(values).length === 0) {
    await kv.delete(KV_NODE_LIMITS, id);
  } else {
    await kv.set(KV_NODE_LIMITS, id, values);
  }

  await audit(ctx.services, request, {
    action: 'node.limits',
    target: id,
    data: { before, after: values },
  });

  return view(id, node, values);
};

/** @type {RouteSpec[]} */
export const NODE_LIMIT_ROUTES = [
  {
    method: 'GET',
    url: '/nodes/:id/limits',
    preHandler: requireRead(),
    handler: getLimits,
  },
  {
    method: 'PUT',
    url: '/nodes/:id/limits',
    preHandler: requireAdmin(),
    sensitive: { lines: ['limits'], action: changes },
    handler: setLimits,
  },
];
