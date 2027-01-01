import { noticesFor } from '#access/feeds.mjs';
import { inboxOwner } from '#access/principal.mjs';
import { forbidden } from '#core/errors.mjs';
import { deliveryStatus } from '#messaging/notification-delivery.mjs';
import {
  notificationChange,
  notificationQuery,
  notifications,
} from '#services/notifications.mjs';

import { audit } from '../audit.mjs';
import { authOf } from '../auth/caller.mjs';
import { isPersonToken, readerOf } from '../auth/rights.mjs';
import { readScope, requestPosterOf } from '../auth/scope/visibility.mjs';
import { validate } from '../validation.mjs';

/** @import { FastifyRequest } from 'fastify' */
/** @import { RouteContext } from '../types.d.ts' */

/** @import { z } from 'zod' */

/**
 * @param {FastifyRequest} request - Caller and notification change
 * @returns {z.output<typeof notificationChange> | undefined}
 * A validated change on POST requests.
 */
function inboxAction(request) {
  const change =
    request.method === 'POST'
      ? validate(notificationChange, request.body, 'body')
      : undefined;
  if (change && isPersonToken(authOf(request))) {
    throw forbidden(
      'a token may not change what its person is told: do it on the dashboard'
    );
  }
  if (change?.action === 'test' && !authOf(request).personId) {
    throw forbidden('Sign in with a linked profile to test delivery.');
  }
  return change;
}

/**
 * Resolve visibility before reading personal state.
 * @param {RouteContext} ctx - Daemon
 * @param {FastifyRequest} request - Caller
 * @returns {Promise<Awaited<ReturnType<typeof notifications>> & Partial<Awaited<ReturnType<typeof deliveryStatus>>>>}
 * Delivery preferences are included only for a linked profile.
 */
export const inbox = async (ctx, request) => {
  const auth = authOf(request);
  const personId = auth.personId;
  const person = await (personId
    ? readerOf(ctx.services, auth)
    : Promise.resolve(undefined));
  const projectIds = await readScope(ctx.services, auth);
  const change = inboxAction(request);
  const page = await notifications(
    ctx.services,
    {
      person,
      projectIds,
      recipientId: auth.personId ?? undefined,
      personId: requestPosterOf(auth),
      owner: inboxOwner(auth),
      admin: auth.role === 'admin',
      mayReview:
        auth.via === 'socket' ||
        (auth.via === 'web' && Boolean(auth.personId && auth.sessionHash)),
      hears: noticesFor(auth),
    },
    ctx.clock.now(),
    {
      ...validate(notificationQuery, request.query, 'query'),
      change: change?.action === 'test' ? undefined : change,
    }
  );
  if (change?.action === 'readSelected') {
    const ids = [...new Set(change.keys)];
    await audit(ctx.services, request, {
      action: change.read ? 'notifications.read' : 'notifications.unread',
      data: { scope: 'selected', ids, count: ids.length },
    });
  }
  if (!auth.personId) {
    return page;
  }
  const status = await deliveryStatus(
    ctx.services,
    auth.personId,
    change?.action === 'test'
      ? { channel: change.channel, now: ctx.clock.now() }
      : undefined
  );
  return { ...page, ...status };
};
