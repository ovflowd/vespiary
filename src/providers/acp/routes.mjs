import { z } from 'zod';

import { audit } from '#api/audit.mjs';
import { requireAdmin, requireRead } from '#api/auth/guard.mjs';
import { mountRoutes } from '#api/mount-routes.mjs';
import { idParams, validate } from '#api/validation.mjs';
import { notFound } from '#core/errors.mjs';

import { ADAPTER_VERSION } from './constants.mjs';
import { installedAdapter } from './install.mjs';
import { acpEnabled, setAcpEnabled } from './switch.mjs';

/** @import { FastifyInstance, FastifyRequest } from 'fastify' */
/** @import { SensitiveAction } from '#access/sensitive.mjs' */
/** @import { RouteSpec } from '#api/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */

export const acpBody = z.strictObject({ enabled: z.boolean() });

/**
 * @param {FastifyRequest} request - The request
 * @throws {VespiaryError} E_NOT_FOUND, for a provider without an adapter
 */
const assertAdapter = request => {
  const { id } = validate(idParams, request.params, 'params');
  if (id !== 'claude') {
    throw notFound(`${id} has no ACP adapter`);
  }
};

/**
 * @param {ModuleContext} ctx - This node
 * @returns {Promise<{ enabled: boolean, version: string, installed: boolean }>}
 * The cluster's switch, and whether this node has the pinned adapter
 */
const status = async ctx => {
  const enabled = await acpEnabled(ctx.services);
  const entry = await installedAdapter(ctx.paths.home);

  return { enabled, version: ADAPTER_VERSION, installed: entry !== null };
};

/**
 * Turning it on lets outside code see the account's login. Turning it off is
 * on no list, as taking something away must be quick.
 *
 * @param {ModuleContext} _ctx - This node
 * @param {FastifyRequest} request - The request
 * @returns {SensitiveAction | null} The action
 */
const turnsOn = (_ctx, request) =>
  validate(acpBody, request.body, 'body').enabled
    ? {
        line: 'commands',
        sentence: 'Run Claude Code jobs through the ACP adapter',
      }
    : null;

/** @type {RouteSpec<ModuleContext>['handler']} */
const readSwitch = async (ctx, request) => {
  assertAdapter(request);
  const current = await status(ctx);

  return current;
};

/** @type {RouteSpec<ModuleContext>['handler']} */
const writeSwitch = async (ctx, request) => {
  assertAdapter(request);
  const { enabled } = validate(acpBody, request.body, 'body');
  await setAcpEnabled(ctx.services, enabled);
  await audit(ctx.services, request, {
    action: 'provider.acp',
    target: 'claude',
    data: { enabled },
  });
  const current = await status(ctx);

  return current;
};

/** @type {RouteSpec<ModuleContext>[]} */
const routes = [
  {
    method: 'GET',
    url: '/providers/:id/acp',
    preHandler: requireRead(),
    handler: readSwitch,
  },
  {
    method: 'PUT',
    url: '/providers/:id/acp',
    preHandler: requireAdmin(),
    sensitive: { lines: ['commands'], action: turnsOn },
    handler: writeSwitch,
  },
];

/**
 * @param {FastifyInstance} app - The API's Fastify instance
 * @param {ModuleContext} ctx - The module context
 */
export const registerAcpRoutes = (app, ctx) => {
  mountRoutes(app, ctx, routes);
};
