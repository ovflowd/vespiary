import { audit } from '#api/audit.mjs';
import { authOf } from '#api/auth/caller.mjs';
import {
  requireAdmin,
  requireRead,
  requireRole,
  requireWholeRead,
} from '#api/auth/guard.mjs';
import { PLATFORMS } from '#config/constants.mjs';

import { briefMessages } from '../brief.mjs';
import { enqueueFor } from '../notes.mjs';
import { enqueueInternal } from '../outbox.mjs';
import { PLATFORM_SPECS } from '../platforms/index.mjs';

/** @import { FastifyReply, FastifyRequest } from 'fastify' */
/** @import { RouteSpec } from '#api/types.d.ts' */
/** @import { MessagingRouteContext, NotificationInput } from '../types.d.ts' */

/**
 * Queues a message to people; the leader delivers it. One of the orchestrator
 * follows the same rules as its `notify_humans`.
 *
 * @param {MessagingRouteContext} ctx - Route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<object>} The queued entry
 */
const notify = async (ctx, request, reply) => {
  const input = /** @type {NotificationInput} */ (request.body ?? {});
  const { role } = authOf(request);
  const queued = await enqueueFor(ctx.services, role, input, ctx.clock.now());

  await audit(ctx.services, request, {
    action: 'messaging.notify',
    target: queued.id,
  });
  reply.status(202);

  return queued;
};

/**
 * Builds the daily brief as of now.
 *
 * @param {MessagingRouteContext} ctx - Route context
 * @param {number} now - Current time
 * @returns {ReturnType<typeof briefMessages>} Both versions of the brief
 */
const briefAt = async ({ services }, now) => {
  const instance = await services.settings.get('instance');

  return briefMessages(services, { now, timezone: instance.timezone });
};

/**
 * Shows the daily brief as it would be sent now.
 *
 * @param {MessagingRouteContext} ctx - Route context
 * @returns {Promise<{ text: string }>} The brief
 */
const previewBrief = async ctx => {
  const { text } = await briefAt(ctx, ctx.clock.now());

  return { text };
};

/**
 * Sends the daily brief now.
 *
 * @param {MessagingRouteContext} ctx - Route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<object>} The queued entry, with the brief
 */
const sendBrief = async (ctx, request, reply) => {
  const now = ctx.clock.now();
  const { text, groupText } = await briefAt(ctx, now);
  const queued = await enqueueInternal(
    ctx.services,
    { kind: 'brief', text, groupText },
    now
  );

  await audit(ctx.services, request, {
    action: 'messaging.brief',
    target: queued.id,
  });
  reply.status(202);

  return { ...queued, text };
};

/**
 * What each platform needs to connect.
 *
 * @returns {{ platforms: object[] }} The platforms
 */
const listPlatforms = () => ({
  platforms: PLATFORMS.map(platform => ({
    platform,
    secrets: PLATFORM_SPECS[platform].secrets,
    groupHint: PLATFORM_SPECS[platform].groupHint,
    pairing: PLATFORM_SPECS[platform].pairs,
  })),
});

/**
 * Notifications, the daily brief and the platform catalogue, answered from the
 * shared store on any node.
 *
 * @type {RouteSpec<MessagingRouteContext>[]}
 */
export const NOTIFY_ROUTES = [
  {
    method: 'POST',
    url: '/messaging/notify',
    preHandler: requireRole('orchestrator'),
    handler: notify,
  },
  {
    method: 'GET',
    url: '/messaging/brief',
    preHandler: requireWholeRead(),
    handler: previewBrief,
  },
  {
    method: 'POST',
    url: '/messaging/brief',
    preHandler: requireAdmin(),
    handler: sendBrief,
  },
  {
    method: 'GET',
    url: '/messaging/platforms',
    preHandler: requireRead(),
    handler: listPlatforms,
  },
];
