import { z } from 'zod';

import { orchestratorOfScope } from '#orchestrator/instances.mjs';
import { boardTextSchema } from '#services/board.mjs';

import { audit } from '../audit.mjs';
import { actorOf } from '../auth/caller.mjs';
import { requireRole, requireWholeRead } from '../auth/guard.mjs';
import { mountRoutes } from '../mount-routes.mjs';
import { validate } from '../validation.mjs';

/** @import { FastifyInstance, FastifyRequest } from 'fastify' */
/** @import { RouteContext, RouteSpec } from '../types.d.ts' */

export const boardBody = z.strictObject({ text: boardTextSchema });

/**
 * Reads the board, with each orchestrator's own section of it.
 *
 * @param {RouteContext} ctx - The route context
 * @returns {Promise<unknown>} The board and its sections
 */
const getBoard = async ctx => {
  const board = await ctx.services.board.get();
  const sections = await ctx.services.board.sections();

  return { ...board, sections };
};

/**
 * Replaces the board's text: an orchestrator's token writes its own section.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The board
 */
const setBoard = async (ctx, request) => {
  const { text } = validate(boardBody, request.body, 'body');
  const board = await ctx.services.board.set(text, actorOf(request), {
    section: orchestratorOfScope(request.auth?.scope),
  });

  await audit(ctx.services, request, {
    action: 'board.set',
    data: { length: text.length },
  });

  return board;
};

/** @type {RouteSpec[]} */
const ROUTES = [
  {
    method: 'GET',
    url: '/board',
    preHandler: requireWholeRead(),
    handler: getBoard,
  },
  {
    method: 'PUT',
    url: '/board',
    preHandler: requireRole('orchestrator'),
    handler: setBoard,
  },
];

/**
 * The orchestrator's board: read by the read roles, written by the
 * orchestrator.
 *
 * @param {FastifyInstance} app - The /api/v1 scope
 * @param {RouteContext} ctx - The route context
 * @returns {Promise<void>}
 */
export const registerBoardRoutes = async (app, ctx) => {
  mountRoutes(app, ctx, ROUTES);
};
