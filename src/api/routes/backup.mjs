import { finished } from 'node:stream';

import { audit } from '../audit.mjs';
import { requireAdmin } from '../auth/guard.mjs';
import { mountRoutes } from '../mount-routes.mjs';

/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import { SensitiveAction } from '#access/sensitive.mjs' */
/** @import { RouteContext, RouteSpec } from '../types.d.ts' */

/**
 * The name a browser saves a backup as: the node and the day.
 *
 * @param {RouteContext} ctx - The route context
 * @returns {string} e.g. `vespiary-main-2026-12-18.db`
 */
const fileName = ctx => {
  const day = new Date(ctx.clock.now()).toISOString().slice(0, 10);
  const node = ctx.config.cluster.nodeName.replaceAll(/[^\w.-]/g, '_');

  return `vespiary-${node}-${day}.db`;
};

/**
 * A backup holds every secret, though encrypted, and everybody's data.
 *
 * @returns {SensitiveAction} The action
 */
const downloads = () => ({
  line: 'backups',
  sentence: 'Download a backup with all data',
});

/**
 * Sends a checked copy of this node's SQLite store, made through the daemon's
 * own connection, with its SHA-256 in `x-vespiary-sha256`. Audited.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<FastifyReply>} The copy
 */
const sendBackup = async (ctx, request, reply) => {
  const backup = await ctx.services.backup.create();

  try {
    await audit(ctx.services, request, {
      action: 'store.backup',
      target: ctx.nodeId,
      data: { size: backup.size, sha256: backup.sha256 },
    });
  } catch (error) {
    await backup.handle.close();

    throw error;
  }

  reply.header(
    'content-disposition',
    `attachment; filename="${fileName(ctx)}"`
  );
  reply.header('content-length', String(backup.size));
  reply.header('x-vespiary-sha256', backup.sha256);
  reply.header('x-content-type-options', 'nosniff');
  reply.header('cache-control', 'no-store');
  reply.type('application/octet-stream');

  const stream = backup.handle.createReadStream({ start: 0 });

  // The stream closes the handle once read or destroyed. A client gone
  // before it was read, or a send that fails before it starts, leaves it
  // unread: the response closing destroys it then.
  finished(reply.raw, () => stream.destroy());

  return reply.send(stream);
};

/** @type {RouteSpec[]} */
const ROUTES = [
  {
    method: 'GET',
    url: '/backup',
    preHandler: requireAdmin(),
    sensitive: { lines: ['backups'], action: downloads },
    handler: sendBackup,
  },
];

/**
 * The store's backup.
 *
 * @param {FastifyInstance} app - The /api/v1 scope
 * @param {RouteContext} ctx - The route context
 * @returns {Promise<void>}
 */
export const registerBackupRoutes = async (app, ctx) => {
  mountRoutes(app, ctx, ROUTES);
};
