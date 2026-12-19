import {
  catalogBody,
  changeCatalog,
  readCatalog,
  suspicious,
  namespace,
} from '#services/catalog.mjs';

import { requireAdmin } from '../auth/guard.mjs';
import { audit, mountRoutes, validate } from '../helpers.mjs';

/** @import {FastifyInstance} from 'fastify' */
/** @import {RouteContext,RouteSpec} from '../types.d.ts' */

const admin = requireAdmin();
/** @type {RouteSpec[]} */
const routes = [
  {
    method: 'GET',
    url: '/mcp-servers',
    preHandler: admin,
    handler:
      /**
       * Review declarations.
       * @param ctx - Services
       */ async ctx => {
        const catalog = await readCatalog(ctx.services);
        const ids = await ctx.services.kv.keys('catalog-jobs');
        const jobs = await Promise.all(
          ids
            .slice(-25)
            .toReversed()
            .map(async id => {
              const snapshot = await ctx.services.kv.get('catalog-jobs', id);
              return { id, ...snapshot };
            })
        );
        return { ...catalog, jobs, warning: suspicious(catalog ?? {}) };
      },
  },
  {
    method: 'POST',
    url: '/mcp-servers',
    preHandler: admin,
    handler:
      /**
       * Apply one owner action.
       * @param ctx - Services
       * @param request - Owner request
       */ async (ctx, request) => {
        const input = validate(catalogBody, request.body, 'body');
        let target;
        if ('name' in input) {
          target = input.name;
        } else {
          target = input.action === 'hub' ? input.hub.name : input.server.name;
        }
        await audit(ctx.services, request, {
          action: `${namespace}.request`,
          target,
          data: { action: input.action },
        });
        const result = await changeCatalog(ctx.services, input);
        await audit(ctx.services, request, {
          action: `mcp-server.${input.action}`,
          target,
          data: input.action === 'install' ? input : {},
        });
        return { ok: true, ...result };
      },
  },
];

/** @param {FastifyInstance} app - API
 * @param {RouteContext} ctx - Services */
export async function registerCatalogRoutes(app, ctx) {
  mountRoutes(app, ctx, routes);
}
