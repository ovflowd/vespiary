import { conflict } from '#core/errors.mjs';
import { testDevice } from '#messaging/push/delivery.mjs';
import { checkBody, enrollBody } from '#messaging/push/sender.mjs';
import { unreadOccurrences } from '#services/notification-groups.mjs';
import { inboxOf } from '#services/notifications.mjs';

import { audit } from '../audit.mjs';
import { authOf } from '../auth/caller.mjs';
import { requireSelf } from '../auth/guard.mjs';
import { SECRET_LIMIT } from '../auth/schemas.mjs';
import { idParams, validate } from '../validation.mjs';

/** @import {SensitiveAction} from '#access/sensitive.mjs' */
/** @import {OccurrenceGroups} from '#services/notification-groups.mjs' */
/** @import {FastifyRequest} from 'fastify' */
/** @import {RouteContext,RouteSpec} from '../types.d.ts' */

const path = '/notifications/push';

/** Resolve only the signed-in person on a node with the installation key.
 * @param {RouteContext} ctx - Daemon
 * @param {FastifyRequest} request - Session request
 * @returns {{person:string,session:string,devices:RouteContext["services"]["pushDevices"]}} The current owner and device service
 */
function owner(ctx, request) {
  if (ctx.config.cluster.mode === 'satellite') {
    throw conflict('Manage browser notifications on the primary.');
  }
  const auth = authOf(request);
  return {
    person: String(auth.personId),
    session: String(auth.sessionHash),
    devices: ctx.services.pushDevices,
  };
}

/** @type {RouteSpec[]} */
export const pushRoutes = [
  {
    method: 'GET',
    url: path,
    preHandler: requireSelf(),
    /**
     * List public metadata.
     * @param {RouteContext} ctx - Daemon
     * @param {FastifyRequest} request - Browser
     * @returns {Promise<unknown>} Safe response
     */
    async handler(ctx, request) {
      const { person, devices } = owner(ctx, request);
      const list = await devices.list(person);
      return { publicKey: devices.publicKey, devices: list };
    },
  },
  {
    method: 'POST',
    url: path,
    preHandler: requireSelf(),
    config: SECRET_LIMIT,
    sensitive: {
      lines: ['devices'],
      /** Explain the lifetime before confirmation.
       * @returns {SensitiveAction} Passkey prompt
       */
      action: () => ({
        line: 'devices',
        sentence:
          'Turn on browser notifications that continue after your sign-in expires',
      }),
    },
    /**
     * Enroll without replaying the current inbox.
     * @param {RouteContext} ctx - Daemon
     * @param {FastifyRequest} request - Browser
     * @returns {Promise<unknown>} Safe response
     */
    async handler(ctx, request) {
      const { person, session, devices } = owner(ctx, request);
      const input = validate(enrollBody, request.body, 'body');
      const recipient = await ctx.services.people.get(person, { idOnly: true });
      // All that a device remembers, which is more than one delivery reads.
      /** @type {OccurrenceGroups} */
      const occurrenceGroups = new Map();
      const { items } = await inboxOf(
        ctx.services,
        recipient,
        ctx.clock.now(),
        {
          limit: 1000,
          occurrenceGroups,
        }
      );
      const { id, label } = await devices.enroll(person, session, {
        ...input,
        unread: unreadOccurrences(items, occurrenceGroups).map(row => row.key),
      });
      await audit(ctx.services, request, {
        action: 'push.enroll',
        target: id,
        data: { label },
      });
      const sent = await testDevice(ctx.services, person, id);
      return { id, sent };
    },
  },
  {
    method: 'POST',
    url: `${path}/check`,
    preHandler: requireSelf(),
    /**
     * Relink this browser after sign-in.
     * @param {RouteContext} ctx - Daemon
     * @param {FastifyRequest} request - Browser
     * @returns {Promise<unknown>} Safe response
     */
    async handler(ctx, request) {
      const { person, session, devices } = owner(ctx, request);
      const { endpoint } = validate(checkBody, request.body, 'body');
      return devices.check(person, session, endpoint);
    },
  },
  {
    method: 'POST',
    url: `${path}/:id/test`,
    preHandler: requireSelf(),
    config: SECRET_LIMIT,
    /**
     * Send a kind-only test.
     * @param {RouteContext} ctx - Daemon
     * @param {FastifyRequest} request - Browser
     * @returns {Promise<unknown>} Safe response
     */
    async handler(ctx, request) {
      const { person } = owner(ctx, request);
      const { id } = validate(idParams, request.params, 'params');
      const sent = await testDevice(ctx.services, person, id);
      return { id, sent };
    },
  },
  {
    method: 'DELETE',
    url: `${path}/:id`,
    preHandler: requireSelf(),
    /**
     * Remove the signed-in person’s device.
     * @param {RouteContext} ctx - Daemon
     * @param {FastifyRequest} request - Browser
     * @returns {Promise<unknown>} Safe response
     */
    async handler(ctx, request) {
      const { person, devices } = owner(ctx, request);
      const { id } = validate(idParams, request.params, 'params');
      const { label } = await devices.remove(person, id);
      await audit(ctx.services, request, {
        action: 'push.remove',
        target: id,
        data: { label },
      });
      return { id };
    },
  },
];
