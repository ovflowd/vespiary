import { dashboardBaseUrl } from '../relying-party.mjs';
import { PATHS } from './constants.mjs';

/** @import { FastifyRequest } from 'fastify' */
/** @import { ModuleContext } from '#src/types.d.ts' */

/**
 * The issuer, which is also where the MCP server lives: the origin of
 * `instance.publicUrl`, else the first dashboard origin, else the
 * request's own.
 *
 * @param {ModuleContext} ctx - The services and the listen port
 * @param {FastifyRequest} request - The request
 * @returns {Promise<string>} The origin, without a trailing slash
 */
export const issuerOf = async (ctx, request) => {
  const instance = await ctx.services.settings.get('instance');
  const dashboard = await ctx.services.settings.get('dashboard');
  const base = dashboardBaseUrl(request, {
    publicUrl: instance.publicUrl,
    origins: dashboard.origins,
    port: ctx.config.listen.port,
  });

  return new URL(base).origin;
};

/**
 * The MCP server's URL: the resource every token is issued for.
 *
 * @param {string} issuer - The issuer
 * @returns {string} The `/mcp` URL
 */
export const resourceOf = issuer => `${issuer}${PATHS.resource}`;

/**
 * The challenge a 401 from `/mcp` carries, pointing clients at the protected
 * resource metadata that names the authorization server (RFC 9728 §5.1).
 *
 * @param {string} issuer - The issuer
 * @returns {string} The `WWW-Authenticate` value
 */
export const bearerChallenge = issuer =>
  `Bearer realm="vespiary", resource_metadata="${issuer}${PATHS.protectedResource}${PATHS.resource}"`;
