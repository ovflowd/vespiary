import { z } from 'zod';

import { askerOf } from '#access/principal.mjs';
import { quoted } from '#access/sensitive.mjs';
import { forbidden } from '#core/errors.mjs';
import {
  acceptance,
  requireTerms,
  recordTerms,
  termsBody,
  readWithoutTerms,
} from '#integrations/terms.mjs';
import {
  catalogBody,
  changeCatalog,
  readCatalog,
  suspicious,
  namespace,
} from '#services/catalog/index.mjs';
import { bundledSkills } from '#services/catalog/market-sources.mjs';
import { compareVersions } from '#updates/versions.mjs';
import { connectionKind } from '#web/lib/terms.mjs';

import { audit } from '../audit.mjs';
import { authOf } from '../auth/caller.mjs';
import { requireAdmin } from '../auth/guard.mjs';
import { mountRoutes } from '../mount-routes.mjs';
import { validate } from '../validation.mjs';

/** @import { Action } from '#services/catalog/hub-index.mjs' */
/** @import { FastifyInstance, FastifyRequest } from 'fastify' */
/** @import { SensitiveAction } from '#access/sensitive.mjs' */
/** @import {RouteContext,RouteSpec} from '../types.d.ts' */

/** @import { Catalog } from '#services/catalog/index.mjs' */

/**
 * @typedef {Partial<Catalog> & {
 * bundled: ReturnType<typeof bundledSkills> | undefined,
 * jobs: ({ id: string } & Record<string, unknown>)[],
 * warning: boolean
 * }} CatalogView
 */

export const catalogRequest = z.union(
  catalogBody.options.map(schema =>
    ['save', 'sync', 'install'].includes(schema.shape.action.value)
      ? schema.safeExtend(acceptance.shape)
      : schema
  )
);

/**
 * The actions of the catalog that install and trust nothing: reading a list
 * again, exporting, showing or hiding a source and removing something.
 */
const QUIET = new Set(['source', 'sync', 'refresh', 'export', 'remove']);

/**
 * What an action of the catalog does. Agents run its servers and follow its
 * skills.
 *
 * @param {Action} input - The action
 * @returns {string} The sentence
 */
const catalogSentence = input => {
  switch (input.action) {
    case 'save':
      return `Install the MCP server ${quoted(input.server.name)}`;
    case 'install':
      return `Install ${quoted(input.name)} from the catalog ${quoted(input.hub)}`;
    case 'scope':
      return `Change where the skill ${quoted(input.name)} is used`;
    case 'hub':
      return `Trust the catalog ${quoted(input.hub.name)}`;
    case 'import':
      return `Replace the content of the catalog ${quoted(input.name)}`;
    default:
      return 'Change the catalog of MCP servers and skills';
  }
};

/**
 * What a catalog action does that is on the list of sensitive actions,
 * before the review of terms that comes with it is used up.
 *
 * @param {RouteContext} _ctx - Services
 * @param {FastifyRequest} request - Owner request
 * @returns {SensitiveAction | null} The action
 */
const installs = (_ctx, request) => {
  const input = readWithoutTerms(catalogBody, request);

  return QUIET.has(input.action)
    ? null
    : { line: 'commands', sentence: catalogSentence(input) };
};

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
       * @param {RouteContext} ctx - Services
       * @returns {Promise<CatalogView>}
       * Saved declarations with optional bundled listings and recent catalog
       * jobs.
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
    sensitive: { lines: ['commands'], action: installs },
    handler:
      /**
       * Apply one owner action.
       * @param {RouteContext} ctx - Services
       * @param {FastifyRequest} request - Owner request
       * @returns {Promise<{ ok: boolean, bundle?: string }>}
       * Bundle preparation includes the packed index.
       */ async (ctx, request) => {
        const body = termsBody(request.body);
        const input = validate(catalogRequest, body, 'body');
        const kind = connectionKind('/mcp-servers', input);
        /** @type {Awaited<ReturnType<typeof requireTerms>>|undefined} */
        let receipt;
        if (kind) {
          receipt = await requireTerms(ctx.services, request, '/mcp-servers');
        }
        if (
          input.action === 'hub' &&
          input.hub.trustUnsigned !== undefined &&
          authOf(request).via !== 'web'
        ) {
          throw forbidden(
            'Changing unsigned trust requires an owner passkey session'
          );
        }
        const target = targetOf(input);
        await audit(ctx.services, request, {
          action: `${namespace}.request`,
          target,
          data: { action: input.action },
        });
        let details = {};
        const auth = authOf(request);
        // Not a session: whoever installs in person approves it too.
        const requesterId = auth.via === 'token' ? askerOf(auth) : undefined;
        /**
         * Commit local changes, approvals and their history together.
         * @returns {Promise<{ ok: boolean, bundle?: string }>}
         * Bundle preparation includes the packed index.
         */
        const apply = async () => {
          const result = await changeCatalog(
            ctx.services,
            input,
            state => {
              details = transition(input, state);
            },
            requesterId
          );
          if (receipt) {
            await recordTerms(ctx.services, receipt, target);
          }
          await audit(ctx.services, request, {
            action: `mcp-server.${input.action}`,
            target,
            data: { ...auditData(input), ...details },
          });
          return { ok: true, ...result };
        };
        try {
          // Fetch remote publications outside a store transaction.
          if (input.action === 'refresh' || input.action === 'sync') {
            return await apply();
          }
          return await ctx.services.kv.transaction(apply);
        } catch (error) {
          await audit(ctx.services, request, {
            action: 'mcp-server.failure',
            target,
            data: { ...details, attempt: input.action },
          });
          throw error;
        }
      },
  },
];

/** @param {FastifyInstance} app - API
 * @param {RouteContext} ctx - Services */
export async function registerCatalogRoutes(app, ctx) {
  mountRoutes(app, ctx, routes);
}

/**
 * Keep acknowledgement fields out of both audit and installation history.
 * @param {Action} input - Catalog action
 * @returns {{ trustUnsigned?: boolean, action?: 'install', hub?: string, name?: string, checksum?: string, global?: boolean, projects?: Record<string, boolean> }}
 * The review fields retained for hub trust and installation changes.
 */
function auditData(input) {
  if (input.action === 'hub') {
    return { trustUnsigned: input.hub.trustUnsigned ?? false };
  }
  if (input.action === 'install') {
    const { action, hub, name, checksum, global, projects } = input;
    return { action, hub, name, checksum, global, projects };
  }
  return {};
}

/**
 * @param {Action} input - Catalog action
 * @returns {string} The catalog name used to correlate audit entries.
 */
function targetOf(input) {
  if ('name' in input) {
    return input.name;
  }
  return input.action === 'hub' ? input.hub.name : input.server.name;
}

/**
 * @param {Action} input - Reviewed action
 * @param {Awaited<ReturnType<typeof readCatalog>>} state - Prior declarations
 * @returns {{ enabled?: boolean, kind?: string, before?: string, after?: string, rollback?: boolean }}
 * Source state or version history for the audit entry.
 */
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
/**
 * @param {Extract<Action,{checksum:string}>} input - Pin
 * @param {NonNullable<Awaited<ReturnType<typeof readCatalog>>>} state - Prior catalog
 * @returns {{ kind: string, before?: string, after?: string, rollback: boolean }}
 * The version change, with rollback flagged for a previously installed older
 * pin.
 */
function pinTransition(input, state) {
  if (input.action === 'scope') {
    const version = state.skills[input.name]?.skill.version;
    return { kind: 'skill', before: version, after: version, rollback: false };
  }
  const hub =
    input.hub === 'vespiary' ? bundledSkills() : state.hubs[input.hub];
  const pin = hub?.items.find(
    row => row.name === input.name && row.checksum === input.checksum
  );
  const server = pin && 'server' in pin;
  const before = server
    ? state.servers[input.name]?.server.version
    : state.skills[input.name]?.skill.version;
  const after = server ? pin.server.version : pin?.version;
  const rollback = state.history?.some(
    row =>
      row.hub === input.hub &&
      row.name === input.name &&
      row.checksum === input.checksum &&
      before &&
      after &&
      compareVersions(after, before) < 0
  );
  return {
    kind: server ? 'server' : 'skill',
    before,
    after,
    rollback: Boolean(rollback),
  };
}
