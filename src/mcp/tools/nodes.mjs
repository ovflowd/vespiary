import { z } from 'zod';

import { clusterView } from '#cluster/health.mjs';
import { getTunnelHub } from '#cluster/tunnel/hub.mjs';
import { forbidden, invalid, notFound } from '#core/errors.mjs';
import { matchNode, nodeLabel } from '#core/node-name.mjs';
import { ago } from '#core/time.mjs';
import { jobCapacityText } from '#executor/capacity.mjs';
import { capabilityChangeSchema } from '#services/nodes.mjs';
import { assertMayUndrain } from '#updates/rollout/index.mjs';
import { getRequest } from '#updates/state.mjs';

import { IDEMPOTENT_WRITE } from '../constants.mjs';
import { audit } from './audit.mjs';
import { confirmThen, confirmInput } from './confirm.mjs';
import { defineTool } from './definition.mjs';
import { result } from './result.mjs';

/** @import { ToolCall, ToolDefinition, ToolResult } from '../types.d.ts' */

/** @typedef {Awaited<ReturnType<typeof clusterView>>['nodes'][number]} NodeView */

const nodeRef = z.string().min(1).max(200).describe('node id or name');

/**
 * One line per node: name, id, role, health, what it does and its version.
 *
 * @param {NodeView} node - The node
 * @param {number} now - The time now, in ms
 * @returns {string} The line
 */
const nodeLine = (node, now) =>
  `- ${node.name} (${node.id}, ${node.role}${node.leader ? ', leader' : ''}): ${node.health}, does ` +
  `${node.capabilities.join(', ') || 'nothing'}, capacity ${jobCapacityText(node.jobCapacity)}, ` +
  `${node.running} running, v${node.version}, seen ${ago(node.lastSeenAt, now)}`;

/**
 * A satellite's tunnel as this node holds it, for the end of its line.
 *
 * @param {ToolCall} call - The caller and its context
 * @param {NodeView} node - The node
 * @returns {string} `, tunnel connected (12 ms)`, or nothing for other nodes
 * and where no tunnels are held
 */
const tunnelNote = (call, node) => {
  const hub = getTunnelHub(call.ctx);

  if (!hub || node.role !== 'satellite') {
    return '';
  }

  const tunnel = hub.info(node.id);
  const latency = tunnel.latencyMs === null ? '' : ` (${tunnel.latencyMs} ms)`;

  return `, tunnel ${tunnel.state}${latency}`;
};

/**
 * A node of the cluster view, by id or name.
 *
 * @param {ToolCall} call - The caller and the services
 * @param {string} ref - The node's id or name
 * @returns {Promise<NodeView>} The node
 */
const findNode = async (call, ref) => {
  const view = await clusterView(call.ctx);
  const node = matchNode(view.nodes, ref);

  if (!node) {
    throw notFound(`node ${ref} not found`);
  }

  return node;
};

/**
 * The tool that drains or undrains a node.
 *
 * @param {boolean} draining - Whether it drains
 * @returns {ToolDefinition} The tool
 */
const drainTool = draining =>
  defineTool({
    name: draining ? 'node_drain' : 'node_undrain',
    title: draining ? 'Drain a node' : 'Take a node back into service',
    description: draining
      ? 'Stop leasing new jobs to a node; the jobs it runs finish. Undo with node_undrain.'
      : 'Let a drained node lease jobs again. Refused while an update is pending on it.',
    access: 'operate',
    input: z.strictObject({ node: nodeRef }),
    annotations: IDEMPOTENT_WRITE,
    /**
     * Drains or undrains the node and audits it.
     *
     * @param {{ node: string }} args - The validated input
     * @param {ToolCall} call - The caller, its context and the services
     * @returns {Promise<ToolResult>} The text and structured result
     */
    async run(args, call) {
      const found = await findNode(call, args.node);

      if (!draining) {
        await assertMayUndrain(call.ctx, found.id);
      }

      const node = await call.services.nodes.setDraining(
        found.id,
        draining,
        call.actor
      );
      await audit(call, draining ? 'node.drain' : 'node.undrain', node.id);

      return result(
        `${node.name} ${draining ? 'is draining' : 'takes jobs again'}.`,
        { node }
      );
    },
  });

const nodeSetCapabilitiesInput = z.strictObject({
  node: nodeRef,
  enable: capabilityChangeSchema.shape.enable,
  disable: capabilityChangeSchema.shape.disable,
  ...confirmInput,
});

export const nodeTools = [
  defineTool({
    name: 'nodes_list',
    title: 'Cluster nodes',
    description:
      "List the cluster's nodes with role, health (online/stale/draining), capabilities (agents/runners/files; a node without agents runs no jobs), capacity, which one leads and each satellite's tunnel (connected/reconnecting/down, with its last round trip).",
    access: 'read',
    input: z.strictObject({}),
    annotations: { readOnlyHint: true, openWorldHint: false },
    /**
     * Runs `nodes_list`.
     *
     * @param {Record<string, never>} _args - The validated input (unused)
     * @param {ToolCall} call - The caller, its context and the services
     * @returns {Promise<ToolResult>} The text and structured result
     */
    async run(_args, call) {
      const view = await clusterView(call.ctx);
      const now = call.ctx.clock.now();
      const lines = view.nodes.map(
        node => `${nodeLine(node, now)}${tunnelNote(call, node)}`
      );

      return result(lines.join('\n') || 'No nodes registered.', view);
    },
  }),

  defineTool({
    name: 'node_get',
    title: 'One node',
    description:
      'One node in full: health, capabilities, platform, capacity, labels, jobs running, version, when it was last ' +
      "seen, a satellite's tunnel, and an update pending on it.",
    access: 'observe',
    input: z.strictObject({ node: nodeRef }),
    annotations: { readOnlyHint: true, openWorldHint: false },
    /**
     * Runs `node_get`.
     *
     * @param {{ node: string }} args - The validated input
     * @param {ToolCall} call - The caller, its context and the services
     * @returns {Promise<ToolResult>} The text and structured result
     */
    async run(args, call) {
      const node = await findNode(call, args.node);
      const update = await getRequest(call.services, node.id);
      const now = call.ctx.clock.now();
      const pending = update ? `\nupdate pending: ${update.target}` : '';

      const tunnel = tunnelNote(call, node);

      return result(`${nodeLine(node, now).slice(2)}${tunnel}${pending}`, {
        node,
        update,
      });
    },
  }),

  drainTool(true),
  drainTool(false),

  defineTool({
    name: 'node_set_capabilities',
    title: 'Change what a node does',
    description:
      'Switch capabilities of a node off, or for admins on: agents (runs jobs), runners (hosts remote runner ' +
      'pools), files (shares folders). Every change is confirmed by the person first (or a human approves, then ' +
      'call again with the same arguments and approval_ref). Operators may only turn capabilities off.',
    access: 'operate',
    input: nodeSetCapabilitiesInput,
    annotations: { destructiveHint: true, openWorldHint: false },
    confirm: 'ask',
    /**
     * Runs `node_set_capabilities`, always confirmed. Turning a capability
     * on widens what a node does (sharing its folders, joining the job
     * pool), which REST leaves to admins, so MCP does too.
     *
     * @param {z.output<typeof nodeSetCapabilitiesInput>} args - The validated input
     * @param {ToolCall} call - The caller, its context and the services
     * @returns {Promise<ToolResult>} The text and structured result
     */
    async run(args, call) {
      const change = { enable: args.enable, disable: args.disable };

      if (change.enable.length === 0 && change.disable.length === 0) {
        throw invalid('pass the capabilities to enable or disable');
      }

      if (change.enable.length > 0 && call.auth.role !== 'admin') {
        throw forbidden(
          `only an admin turns a capability on (${change.enable.join(', ')}); an operator may turn them off`
        );
      }

      const found = await findNode(call, args.node);
      /**
       * Changes the capabilities and audits it.
       *
       * @returns {Promise<ToolResult>} The text and structured result
       */
      const act = async () => {
        const node = await call.services.nodes.setCapabilities(
          found.id,
          change,
          call.actor
        );
        await audit(call, 'node.capabilities', node.id, {
          ...change,
          capabilities: node.capabilities,
        });

        return result(
          `${node.name} does ${node.capabilities.join(', ') || 'nothing'} now.`,
          { node }
        );
      };

      const parts = [
        change.enable.length ? `turn on ${change.enable.join(', ')}` : '',
        change.disable.length ? `turn off ${change.disable.join(', ')}` : '',
      ].filter(Boolean);

      return confirmThen(call, {
        // Turning work on for a server is a setting of the installation.
        owner: change.enable.length > 0,
        tool: 'node_set_capabilities',
        target: found.id,
        summary: `On node ${nodeLabel(found)}, ${parts.join(' and ')}`,
        whole: true,
        args: {
          node: found.id,
          enable: change.enable.toSorted(),
          disable: change.disable.toSorted(),
        },
        ref: args.approval_ref,
        waitSec: args.wait_sec,
        act,
      });
    },
  }),
];
