import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { nodeHealth } from '#cluster/health.mjs';
import { conflict, notFound } from '#core/errors.mjs';
import { MIN_NODE_VERSION, nodeVersionOk } from '#core/node-version.mjs';
import { VERSION } from '#core/version.mjs';

import { KV_NAMESPACE, SYSTEM_NODE_TARGET } from '../constants.mjs';
import { getReport } from '../state.mjs';
import { compareVersions, extractVersion } from '../versions.mjs';
import { channel } from './node.mjs';

/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {NodeInfo} from '#services/types.d.ts' */

export const rolloutBody = z.strictObject({
  action: z.enum(['preview', 'start', 'pause', 'resume', 'cancel', 'status']),
  node: z.string().min(1).max(100).optional(),
  version: z.string().max(64).optional(),
});
/** @typedef {z.infer<typeof rolloutBody>} Control */
/** @typedef {{id:string,name:string,from:string,channel:string,attempt:string,state:string,steps:string[],since:number,restore:boolean,detail?:string}} Step */
/** @typedef {{actorPersonId?:string|null,tokenId?:string}} Behind */
/** @typedef {{primary:string,version:string,status:string,actor:string,behind?:Behind,nodes:Step[],automatic:boolean}} Plan */
/**
 * Provides exact actions for both dry runs and execution.
 * @param {string} kind - Update channel
 * @param {string} version - Target
 * @param {boolean} change - Install needed
 * @returns {string[]}
 * Channel-specific actions for bringing a node to the requested version.
 */
const steps = (kind, version, change) => {
  const checks = [
    `Verify ${version}`,
    'vespiary doctor --json',
    'Check transport and acquire one smoke lease',
  ];
  if (!change) {
    return checks;
  }
  if (kind === 'coder') {
    return [`Update the Coder workspace template to ${version} and rebuild`];
  }
  if (kind === 'unknown') {
    return ['Wait for the satellite to report its update channel'];
  }
  if (kind === 'unavailable') {
    return [
      'Install a rollout-capable node and system update helper or Docker image first',
    ];
  }
  const restart =
    kind === 'docker'
      ? 'Restart supervised daemon'
      : 'Refresh daemon, agent template, memory slice and broker socket, restart service';
  return [
    'Drain and wait up to 15 minutes',
    `Verify SHA256SUMS and install vespiary-${version}.tgz via ${kind}`,
    restart,
    ...checks,
    'Restore prior drain state on success, roll back on failed checks',
  ];
};

/**
 * Why a satellite's Node.js cannot run what the primary runs. Its own helper
 * may be too old to check, and would undo the update only after the drain.
 * @param {ModuleContext} ctx - Primary
 * @param {string} id - Satellite
 * @returns {Promise<string|undefined>} What to do there, if its last report shows an old one
 */
const oldNode = async (ctx, id) => {
  const report = await getReport(ctx.services, id);
  const item = report?.items.find(entry => entry.id === SYSTEM_NODE_TARGET);
  const found = extractVersion(item?.installed);
  return found && !nodeVersionOk(found)
    ? `It runs Node.js ${found}. Move it to Node.js ${MIN_NODE_VERSION.join('.')} or later (docs/updates.md#move-to-nodejs-26) and plan again two minutes later.`
    : undefined;
};

/**
 * Freezes a node's current version and supported channel.
 * @param {ModuleContext} ctx - Primary
 * @param {NodeInfo} node - Registered node
 * @param {string} version - Target
 * @returns {Promise<Step>} The node’s rollout step
 */
const planNode = async (ctx, node, version) => {
  const self = node.id === ctx.nodeId;
  const info = await ctx.services.kv.get(KV_NAMESPACE, `channel:${node.id}`);
  const kind = self ? channel() : (info ?? 'unknown');
  const from = self ? VERSION : node.version;
  const current = from === version;
  let state = 'waiting';
  if (!self && current) {
    state = 'current';
  }
  if (kind === 'coder' && !current) {
    state = 'template';
  } else if (
    !self &&
    !current &&
    nodeHealth(node, ctx.clock.now()) !== 'online'
  ) {
    state = 'offline';
  }
  let detail;
  if (!self && state === 'waiting') {
    detail = await oldNode(ctx, node.id);
    state = detail ? 'blocked' : state;
  }
  return {
    id: node.id,
    name: node.name,
    from,
    channel: kind,
    attempt: randomUUID(),
    state,
    steps: ['current', 'offline', 'blocked'].includes(state)
      ? []
      : steps(kind, version, !current),
    since: 0,
    restore: false,
    detail,
  };
};
/**
 * Pins the primary release and snapshots satellites in stable id order.
 * @param {ModuleContext} ctx - Primary
 * @param {Control} input - Selection
 * @param {string} actor - Initiator
 * @returns {Promise<Plan>} Proposed plan
 */
export const preview = async (ctx, input, actor) => {
  const automatic = actor === 'automatic';
  const version = await target(ctx, input, automatic);
  const coordinated =
    ctx.config.cluster.mode === 'member' && version !== VERSION;
  const guidance =
    'Drain the cluster and stop all PostgreSQL members before upgrading them together';
  if (coordinated && input.action === 'start') {
    throw conflict(guidance);
  }
  const all = await ctx.services.nodes.list();
  const nodes = [];
  for (const node of all.toSorted((a, b) => a.id.localeCompare(b.id))) {
    const self = node.id === ctx.nodeId;
    if (
      !self &&
      (node.role !== 'satellite' || (input.node && node.id !== input.node))
    ) {
      continue;
    }
    const row = await planNode(ctx, node, version);
    if (self) {
      if (coordinated) {
        row.state = 'blocked';
        row.detail = guidance;
        row.steps = [guidance];
      }
      nodes.unshift(row);
    } else {
      nodes.push(row);
    }
  }
  if (input.node && !nodes.some(row => row.id === input.node)) {
    throw notFound('Unknown satellite');
  }
  return {
    primary: ctx.nodeId,
    version,
    actor,
    automatic,
    status: 'preview',
    nodes,
  };
};

/**
 * @param {ModuleContext} ctx - Primary
 * @param {Control} input - Selection
 * @param {boolean} automatic - Follow the running primary
 * @returns {Promise<string>}
 * The validated release version selected for the rollout.
 */
const target = async (ctx, input, automatic) => {
  const report = await getReport(ctx.services, ctx.nodeId);
  const latest = report?.items.find(item => item.id === 'vespiary')?.latest;
  const single = input.node && input.node !== ctx.nodeId;
  const version =
    !single && !automatic && latest && compareVersions(latest, VERSION) > 0
      ? latest
      : VERSION;
  if (input.version && input.version !== version) {
    throw conflict(`Expected release ${version}. Check for updates again.`);
  }
  return version;
};
