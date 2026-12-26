import { mountRoutes } from '#api/mount-routes.mjs';
import { unavailable } from '#core/errors.mjs';

import { CHANNEL_ROUTES } from './channels.mjs';
import { IDENTITY_NAME_ROUTES } from './identity-names.mjs';
import { LIVE_ROUTES } from './live.mjs';
import { NOTIFY_ROUTES } from './notify.mjs';
import { registerWebUploadRoute } from './web-uploads.mjs';
import { WEB_CHAT_ROUTES } from './web.mjs';

/** @import { FastifyInstance } from 'fastify' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Hub } from '../hub.mjs' */
/** @import { MessagingRouteContext } from '../types.d.ts' */

/**
 * Messaging routes, mounted under /api/v1 on every node. Channel configuration
 * goes through the settings service (shared store, any node); live operations
 * need the leader, where the connections are.
 *
 * @param {FastifyInstance} app - The /api/v1 scope
 * @param {ModuleContext} ctx - Module context
 * @param {() => Hub | null} getHub - The running hub, or null on a node that
 * does not lead
 * @returns {Promise<void>}
 */
export const registerMessagingRoutes = async (app, ctx, getHub) => {
  /** @type {MessagingRouteContext} */
  const routeCtx = {
    services: ctx.services,
    clock: ctx.clock,
    paths: ctx.paths,
    currentHub: getHub,
    /**
     * The running hub, for live operations.
     *
     * @returns {Hub} The hub
     */
    hub: () => {
      const current = getHub();

      if (!current) {
        throw unavailable(
          'messaging is still starting, or runs on the cluster leader'
        );
      }

      return current;
    },
  };

  mountRoutes(app, routeCtx, [
    ...CHANNEL_ROUTES,
    ...IDENTITY_NAME_ROUTES,
    ...LIVE_ROUTES,
    ...NOTIFY_ROUTES,
    ...WEB_CHAT_ROUTES,
  ]);
  await registerWebUploadRoute(app, routeCtx);
};
