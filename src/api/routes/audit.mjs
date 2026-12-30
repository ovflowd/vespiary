import { z } from 'zod';

import { every } from '#core/schedule.mjs';
import { auditEntryWithoutChatIdentities } from '#services/chat-identities.mjs';
import { idCursor } from '#services/input-schemas.mjs';

import { authOf } from '../auth/caller.mjs';
import { requireEverywhere } from '../auth/guard.mjs';
import { accessHolds } from '../auth/scope/stream-access.mjs';
import { mountRoutes } from '../mount-routes.mjs';
import { openSse } from '../sse.mjs';
import { validate } from '../validation.mjs';

/** @import { FastifyReply, FastifyInstance, FastifyRequest } from 'fastify' */
/** @import { RouteContext, RouteSpec } from '../types.d.ts' */

export const listQuery = z.object({
  area: z.literal('integrations').optional(),
  search: z.string().trim().min(1).max(200).optional(),
  since: z.iso.date().optional(),
  until: z.iso.date().optional(),
  limit: z.coerce.number().int().min(1).max(1000).optional(),
  before: idCursor.optional(),
  action: z.string().min(1).optional(),
  actor: z.string().min(1).optional(),
});

/**
 * Lists audit entries, newest first.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ entries: unknown[], next: string | null }>} The entries
 */
const listAudit = async (ctx, request) => {
  const query = validate(listQuery, request.query, 'query');
  const page = await ctx.services.audit.page(query);

  return authOf(request).role === 'admin'
    ? page
    : { ...page, entries: page.entries.map(auditEntryWithoutChatIdentities) };
};

export const auditStreamQuery = listQuery
  .omit({ before: true, limit: true })
  .extend({
    after: idCursor.optional(),
  });

/**
 * Follow committed rows across daemon instances. Only advance past unmatched
 * rows up to a watermark read before the filtered query.
 * @param {RouteContext} ctx - Services and stream registry
 * @param {FastifyRequest} request - Filters and resume header
 * @param {FastifyReply} reply - SSE transport
 * @returns {Promise<void>}
 */
const streamAudit = async (ctx, request, reply) => {
  const query = validate(auditStreamQuery, request.query, 'query');
  const last = request.headers['last-event-id'];
  const cursor = last ? validate(idCursor, last, 'header') : query.after;
  const holds = await accessHolds(ctx.services, authOf(request));
  const { audit } = ctx.services;
  const owner = authOf(request).role === 'admin';
  let after = await audit.resumePosition(cursor, query);
  const stream = openSse(request, reply, { streams: ctx.streams });

  /** Drain a burst without overlapping database reads. */
  const poll = async () => {
    const allowed = await holds();
    if (!allowed) {
      stream.close();
      return;
    }
    const latest = await audit.latestPosition();
    const limit = 100;
    while (after < latest && stream.ready()) {
      const batch = await audit.published(
        query,
        { after, through: latest },
        limit
      );
      for (const { entry, position } of batch) {
        if (!stream.ready()) {
          return;
        }
        const data = owner ? entry : auditEntryWithoutChatIdentities(entry);
        stream.send({ id: entry.id, event: 'audit', data });
        after = position;
      }
      if (batch.length < limit) {
        after = latest;
      }
    }
  };
  const timer = every(1000, poll, () => stream.close());
  stream.onClose(() => clearInterval(timer));
};

/** @type {RouteSpec[]} */
const ROUTES = [
  {
    method: 'GET',
    url: '/audit/stream',
    config: { sessionProof: 'view' },
    preHandler: requireEverywhere('manage'),
    handler: streamAudit,
  },
  {
    method: 'GET',
    url: '/audit',
    preHandler: requireEverywhere('manage'),
    handler: listAudit,
  },
];

/**
 * The audit log, for who manages every project.
 *
 * @param {FastifyInstance} app - The /api/v1 scope
 * @param {RouteContext} ctx - The route context
 * @returns {Promise<void>}
 */
export const registerAuditRoutes = async (app, ctx) => {
  mountRoutes(app, ctx, ROUTES);
};
