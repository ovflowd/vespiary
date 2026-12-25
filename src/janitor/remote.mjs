import { randomUUID } from 'node:crypto';

import { nodeByRef } from '#cluster/node-ref.mjs';
import { getTunnelHub } from '#cluster/tunnel/hub.mjs';
import { conflict, unavailable } from '#core/errors.mjs';

import { JANITOR_CALL_TIMEOUT_MS } from './constants.mjs';
import { storedReport } from './registry.mjs';

/** @import { NodeInfo } from '#services/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { JanitorReport } from './types.d.ts' */

/**
 * Asks a satellite over its tunnel to this node. A satellite whose tunnel is
 * down, or on another member, cannot be asked from here.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {NodeInfo} node - The satellite
 * @param {{ op: 'janitor.report' | 'janitor.run', params: Record<string, unknown>, timeoutMs?: number }}
 * call - The op, its parameters and its timeout
 * @returns {Promise<any>} The node's answer
 */
const askSatellite = async (ctx, node, { op, params, timeoutMs }) => {
  const hub = getTunnelHub(ctx);

  if (!hub) {
    throw unavailable('this node holds no tunnels: ask the primary');
  }

  if (!hub.connected(node.id)) {
    throw unavailable(
      `${node.name} is offline: it has no tunnel to this node right now`
    );
  }

  const answer = await hub.call(node.id, op, params, { timeoutMs });

  return answer;
};

/**
 * The node a janitor call is for: this one when none is named, else by id or
 * name, as the node file commands take it.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {string | undefined} ref - The node's id or name
 * @returns {Promise<string>} Its id
 */
export const janitorNodeId = async (ctx, ref) => {
  if (ref === undefined || ref === ctx.nodeId) {
    return ctx.nodeId;
  }

  const node = await nodeByRef(ctx, ref);

  return node.id;
};

/**
 * A node's last janitor report: this node's and a member's from the store
 * they share, a satellite's over its tunnel.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {string} nodeId - The node
 * @returns {Promise<JanitorReport | null>} The report, null before the first
 * pass
 */
export const nodeReport = async (ctx, nodeId) => {
  if (nodeId === ctx.nodeId) {
    return storedReport(ctx);
  }

  const node = await ctx.services.nodes.get(nodeId);

  if (node.role !== 'satellite') {
    return storedReport(ctx, node.id);
  }

  const answer = await askSatellite(ctx, node, {
    op: 'janitor.report',
    params: {},
  });

  return answer.report;
};

/**
 * Runs a janitor pass on a node: this one directly, a satellite over its
 * tunnel. Members hold no tunnels to each other, so another member's pass is
 * run on that member.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {{ nodeId: string, apply: boolean, full: boolean }} request - The
 * node and what to do
 * @param {(request: { apply: boolean, full: boolean }) => Promise<JanitorReport>}
 * runHere - Runs a pass on this node
 * @returns {Promise<JanitorReport>} The pass's report
 */
export const nodeRun = async (ctx, { nodeId, apply, full }, runHere) => {
  if (nodeId === ctx.nodeId) {
    return runHere({ apply, full });
  }

  const node = await ctx.services.nodes.get(nodeId);

  if (node.role !== 'satellite') {
    throw conflict(
      `${node.name} is a member of the cluster: run its janitor there, from its dashboard or with vespiary janitor run on it`
    );
  }

  const answer = await askSatellite(ctx, node, {
    op: 'janitor.run',
    params: { runId: randomUUID(), apply, full },
    timeoutMs: JANITOR_CALL_TIMEOUT_MS,
  });

  return answer.report;
};
