import { forbidden } from '#core/errors.mjs';
import { requireTerms, recordTerms } from '#integrations/terms.mjs';
import {
  catalogBody,
  changeCatalog,
  readCatalog,
  suspicious,
  namespace,
} from '#services/catalog.mjs';
import { bundledSkills } from '#services/market-sources.mjs';
import { connectionKind } from '#web/lib/terms.mjs';

import { requireAdmin } from '../auth/guard.mjs';
import { authOf, audit, mountRoutes, validate } from '../helpers.mjs';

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
        return {
          ...catalog,
          bundled:
            catalog?.sources?.vespiary === false ? undefined : bundledSkills(),
          jobs,
          warning: suspicious(catalog ?? {}),
        };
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
        const kind = connectionKind('/mcp-servers', request.body);
        let receipt;
        if (kind) {
          receipt = await requireTerms(ctx.services, request, '/mcp-servers');
        }
        const input = validate(catalogBody, request.body, 'body');
        if (
          input.action === 'hub' &&
          input.hub.trustUnsigned !== undefined &&
          authOf(request).via !== 'web'
        ) {
          throw forbidden(
            'Changing unsigned trust requires an owner passkey session'
          );
        }
        let data = {};
        if (input.action === 'hub') {
          data = { trustUnsigned: input.hub.trustUnsigned ?? false };
        } else if (input.action === 'install') {
          data = input;
        }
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
        let details = {};
        let result;
        try {
          result = await changeCatalog(ctx.services, input, state => {
            details = transition(input, state);
          });
        } catch (error) {
          await audit(ctx.services, request, {
            action: 'mcp-server.failure',
            target,
            data: { ...details, attempt: input.action },
          });
          throw error;
        }
        if (receipt) {
          await recordTerms(ctx.services, receipt, target);
        }
        await audit(ctx.services, request, {
          action: `mcp-server.${input.action}`,
          target,
          data: { ...data, ...details },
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

/** @param {import('#services/hub-index.mjs').Action} input - Reviewed action
 * @param {Awaited<ReturnType<typeof readCatalog>>} state - Prior declarations */
function transition(input, state) {
  if (input.action === 'source') {
    return { enabled: input.enabled };
  }
  if (input.action === 'save') {
    return {
      kind: 'server',
      before: state?.servers[input.server.name]?.server.version,
      after: input.server.version,
    };
  }
  if (input.action === 'remove') {
    return {
      kind: input.kind,
      before:
        input.kind === 'skills'
          ? state?.skills[input.name]?.skill.version
          : state?.servers[input.name]?.server.version,
    };
  }
  if (input.action !== 'install' && input.action !== 'scope') {
    return {};
  }
  return pinTransition(input, state ?? { servers: {}, skills: {}, hubs: {} });
}
/** @param {Extract<import('#services/hub-index.mjs').Action,{checksum:string}>} input - Pin
 * @param {NonNullable<Awaited<ReturnType<typeof readCatalog>>>} state - Prior catalog */
function pinTransition(input, state) {
  const hub =
    input.hub === 'vespiary' ? bundledSkills() : state.hubs[input.hub];
  const pin = hub?.items.find(row => row.checksum === input.checksum);
  const server = pin && 'server' in pin;
  const before = server
    ? state.servers[input.name]?.server.version
    : state.skills[input.name]?.skill.version;
  const after = server ? pin.server.version : pin?.version;
  const rollback =
    before &&
    before !== after &&
    state.history?.some(row => row.checksum === input.checksum);
  return {
    kind: server ? 'server' : 'skill',
    before,
    after,
    rollback: Boolean(rollback),
  };
}
