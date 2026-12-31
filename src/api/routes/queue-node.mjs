import { z } from 'zod';

import { audit } from '../audit.mjs';
import { actorOf } from '../auth/caller.mjs';
import { requireEverywhere } from '../auth/guard.mjs';
import { idParams, validate } from '../validation.mjs';
import { mutationResult } from './queue-again.mjs';

/** @import { RouteSpec } from '../types.d.ts' */

export const nodeBody = z.strictObject({
  nodeId: z.string().min(1).max(100).nullable(),
});

/**
 * Moves a waiting job to another node, or lets any node take it.
 *
 * @type {RouteSpec['handler']}
 */
const setJobNode = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const { nodeId } = validate(nodeBody, request.body, 'body');
  const job = await ctx.services.queue.setNode(id, nodeId, actorOf(request));
  await audit(ctx.services, request, {
    action: 'job.node',
    target: id,
    data: { nodeId },
  });
  return mutationResult(ctx, request, job);
};

/** A node runs jobs of every project, so picking one is for who operates them
 * all. @type {RouteSpec} */
export const nodeRoute = {
  method: 'POST',
  url: '/jobs/:id/node',
  preHandler: requireEverywhere('operate'),
  handler: setJobNode,
};
