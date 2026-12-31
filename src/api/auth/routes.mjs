import { PUBLIC_BODY_LIMIT } from '../constants.mjs';
import { mountRoutes } from '../mount-routes.mjs';
import { ADMIN_ROUTES } from './admin.mjs';
import { createAuthContext } from './context.mjs';
import { LOGIN_ROUTES } from './login.mjs';
import { REGISTER_ROUTES } from './register.mjs';

/** @import { FastifyInstance } from 'fastify' */
/** @import { ModuleContext } from '#src/types.d.ts' */

/**
 * Passkey-only authentication for the dashboard (§15): the first-run setup
 * code, invites, WebAuthn registration and sign-in ceremonies, sessions, and
 * the admin views over them. Mounted under /api/v1.
 *
 * @param {FastifyInstance} app - The /api/v1 scope
 * @param {ModuleContext} ctx - The module context
 * @returns {Promise<void>}
 */
export const registerAuthRoutes = async (app, ctx) => {
  const open = [...LOGIN_ROUTES, ...REGISTER_ROUTES].map(route => ({
    bodyLimit: PUBLIC_BODY_LIMIT,
    ...route,
  }));

  mountRoutes(app, createAuthContext(ctx), [...open, ...ADMIN_ROUTES]);
};
