import { counted, shown } from '#access/sensitive.mjs';
import { validate } from '#api/validation.mjs';
import { humanize } from '#web/lib/settings-labels.mjs';

import { agentOf } from './apply.mjs';
import { SYSTEM_NODE_TARGET, SYSTEM_PACKAGES_TARGET } from './constants.mjs';
import { control } from './rollout/index.mjs';
import { rolloutBody } from './rollout/plan.mjs';
import { applyBody } from './schemas.mjs';

/** @import { FastifyRequest } from 'fastify' */
/** @import { SensitiveAction } from '#access/sensitive.mjs' */
/** @import { ModuleContext } from '#src/types.d.ts' */

/** What an update of the system changes, by target. */
const SYSTEM_TARGETS = /** @type {Record<string, string>} */ ({
  [SYSTEM_PACKAGES_TARGET]: 'the system packages',
  [SYSTEM_NODE_TARGET]: 'Node.js',
});

/**
 * Starting an update of Vespiary on the nodes. Looking at the plan, pausing,
 * resuming and cancelling one install nothing new.
 *
 * @param {ModuleContext} ctx - The primary
 * @param {FastifyRequest} request - The request
 * @returns {Promise<SensitiveAction | null>} The action
 */
export const startsRollout = async (ctx, request) => {
  const input = validate(rolloutBody, request.body, 'body');

  if (input.action !== 'start') {
    return null;
  }

  const plan = /** @type {{ version: string, nodes: { from: string }[] }} */ (
    await control(ctx, { ...input, action: 'preview' }, 'preview')
  );
  const nodes = plan.nodes.filter(node => node.from !== plan.version);

  return {
    line: 'updates',
    sentence: `Update ${counted(nodes.length || plan.nodes.length, 'node')} to ${shown(plan.version)}`,
  };
};

/**
 * Updating a tool or the system of one node.
 *
 * @param {ModuleContext} ctx - The primary
 * @param {FastifyRequest} request - The request
 * @returns {Promise<SensitiveAction>} The action
 */
export const appliesUpdate = async (ctx, request) => {
  const { node, target, version } = validate(applyBody, request.body, 'body');
  const { name } = await ctx.services.nodes.get(node ?? ctx.nodeId);
  const what = SYSTEM_TARGETS[target] ?? humanize(agentOf(target) ?? target);
  const to = version ? ` to ${shown(version)}` : '';

  return {
    line: 'updates',
    sentence: `Update ${shown(what)} of ${shown(name)}${to}`,
  };
};
