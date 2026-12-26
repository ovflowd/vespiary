import { z } from 'zod';

import { audit } from '#api/audit.mjs';
import { idParams, validate } from '#api/validation.mjs';

import { nodeByRef } from '../node-ref.mjs';
import { nodeFileHolds } from './node.mjs';
import { cancelQueued, listQueued } from './queue.mjs';

/** @import { FastifyRequest } from 'fastify' */
/** @import { RouteSpec } from '#api/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */

export const queuedParams = z.strictObject({
  id: idParams.shape.id,
  drop: z.string().min(1).max(64),
});

export const holdParams = z.strictObject({
  hold: z.string().min(1).max(80),
});

/**
 * The drops waiting for a node that is away.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<object>} The drops
 */
const listQueue = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const node = await nodeByRef(ctx, id);
  const drops = await listQueued(ctx, node.id);

  return { drops };
};

/**
 * Cancels a drop waiting for a node.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<object>} The drop that went
 */
const cancelDrop = async (ctx, request) => {
  const { id, drop } = validate(queuedParams, request.params, 'params');
  const node = await nodeByRef(ctx, id);
  const entry = await cancelQueued(ctx, node.id, drop);

  await audit(ctx.services, request, {
    action: 'node.files.unqueue',
    target: entry.node,
    data: { queued: entry.id, root: entry.root, name: entry.name },
  });

  return { drop: entry };
};

/**
 * What waits for the person on this node.
 *
 * @param {ModuleContext} ctx - The module context
 * @returns {Promise<object>} The holds
 */
const listHeld = async ctx => {
  const holds = await nodeFileHolds(ctx).list();

  return { node: ctx.nodeId, holds };
};

/**
 * Accepts or rejects one hold on this node, and audits it.
 *
 * @param {'accept' | 'reject'} decision - The decision
 * @returns {RouteSpec<ModuleContext>['handler']} The handler
 */
const decideHeld = decision => async (ctx, request) => {
  const { hold } = validate(holdParams, request.params, 'params');
  const holds = nodeFileHolds(ctx);
  const decide = decision === 'accept' ? holds.accept : holds.reject;
  const done = await decide(hold);

  await audit(ctx.services, request, {
    action: `node.files.${decision}`,
    target: ctx.nodeId,
    data: done,
  });

  return { hold: done };
};

/**
 * Routes for what waits: drops the primary queued for a node that is away,
 * and drops and fetches this node holds for its own person. The holds are
 * this node's alone: no tunnel op reaches them, so a primary can't answer
 * for the person sitting at a satellite, unless something it sent runs on
 * the satellite as the daemon's user and reaches its admin socket.
 *
 * @param {RouteSpec<ModuleContext>['preHandler']} admin - The admin guard
 * @returns {RouteSpec<ModuleContext>[]} The routes
 */
export const waitingFileRoutes = admin => [
  {
    method: 'GET',
    url: '/nodes/:id/files/queue',
    preHandler: admin,
    handler: listQueue,
  },
  {
    method: 'DELETE',
    url: '/nodes/:id/files/queue/:drop',
    preHandler: admin,
    handler: cancelDrop,
  },
  {
    method: 'GET',
    url: '/files/held',
    preHandler: admin,
    handler: listHeld,
  },
  {
    method: 'POST',
    url: '/files/held/:hold/accept',
    preHandler: admin,
    handler: decideHeld('accept'),
  },
  {
    method: 'POST',
    url: '/files/held/:hold/reject',
    preHandler: admin,
    handler: decideHeld('reject'),
  },
];
