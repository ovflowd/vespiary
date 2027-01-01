import { createHash } from 'node:crypto';

import { requireAdmin } from '#api/auth/guard.mjs';
import { validate } from '#api/validation.mjs';
import { conflict } from '#core/errors.mjs';

import { nodeOf } from './binding.mjs';
import { COPY_STALE_MS } from './constants.mjs';
import { heldCopy } from './follow-copy.mjs';
import { getRemoteQueue } from './queue.mjs';
import { copyBody } from './schemas.mjs';
import { bareUrl } from './tunnel/client-state.mjs';

/** @import { FastifyRequest } from 'fastify' */
/** @import { RouteSpec } from '#api/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */

/**
 * What a node keeps to show while this primary is away: the whole copy every
 * time it changed, so nothing can be missed and what is gone is gone.
 *
 * @param {ModuleContext} ctx - Primary
 * @param {FastifyRequest} request - With the digest of the copy the node has
 * @returns {Promise<Record<string, unknown>>} The copy and its digest, or
 * that the node's is the same
 */
const nodeCopy = async (ctx, request) => {
  const { have } = validate(copyBody, request.body, 'body');
  const nodeId = await nodeOf(ctx.services, request);
  const node = await ctx.services.nodes.get(nodeId);
  const copy = await ctx.services.nodeCopies.for(node);
  const digest = createHash('sha256')
    .update(JSON.stringify(copy))
    .digest('hex');

  return digest === have ? { unchanged: true } : { digest, copy };
};

/**
 * What this satellite keeps of its primary's projects and jobs, read from its
 * own database. Read only: these ids are no jobs of this node.
 *
 * @param {ModuleContext} ctx - The module context
 * @returns {Promise<Record<string, unknown>>} The primary, when it last
 * answered and the copy, or nulls without one
 */
const primaryView = async ctx => {
  const client = getRemoteQueue(ctx);

  if (!client) {
    throw conflict('this node has no primary');
  }

  const held = await heldCopy(ctx, client.baseUrl);

  return {
    primary: bareUrl(client.baseUrl),
    answeredAt: held?.answeredAt ?? null,
    stale: held ? ctx.clock.now() - held.answeredAt > COPY_STALE_MS : false,
    copy: held?.copy ?? null,
  };
};

/**
 * A primary's copy for its nodes, and a satellite's view of the one it has.
 *
 * @param {RouteSpec<ModuleContext>['preHandler']} node - The `node` token
 * preHandler
 * @returns {RouteSpec<ModuleContext>[]} The routes
 */
export const copyRoutes = node => [
  {
    method: 'POST',
    url: '/cluster/copy',
    preHandler: node,
    handler: nodeCopy,
  },
  {
    method: 'GET',
    url: '/cluster/primary-view',
    preHandler: requireAdmin(),
    handler: primaryView,
  },
];
