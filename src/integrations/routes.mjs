import { z } from 'zod';

import { assertTokenKeepsChat } from '#access/no-token.mjs';
import { audit } from '#api/audit.mjs';
import { actorOf, authOf } from '#api/auth/caller.mjs';
import {
  requireAdmin,
  requireRead,
  requireWholeRead,
} from '#api/auth/guard.mjs';
import { mountRoutes } from '#api/mount-routes.mjs';
import { queryFlag } from '#api/query-schemas.mjs';
import { validate } from '#api/validation.mjs';
import { notFound } from '#core/errors.mjs';
import { termsKind } from '#git/project-accounts.mjs';
import { standaloneReviewVersion } from '#services/terms.mjs';
import { TERMS } from '#web/lib/terms.mjs';

import { integrationKinds } from './catalog.mjs';
import { INTEGRATION_GROUPS } from './constants.mjs';
import {
  getIntegration,
  listIntegrations,
  removeIntegration,
  testIntegration,
  visibleTo,
} from './registry.mjs';
import {
  currentReceipt,
  termsOwner,
  requireTerms,
  recordTerms,
} from './terms.mjs';

/** @import { FastifyInstance, FastifyRequest } from 'fastify' */
/** @import { RouteSpec } from '#api/types.d.ts' */
/** @import { Integration, IntegrationsRouteContext } from './types.d.ts' */

export const integrationIdParams = z.strictObject({
  id: z.string().min(1).max(120),
});
export const listQuery = z.object({
  group: z.enum(INTEGRATION_GROUPS).optional(),
});
export const removeQuery = z.object({ force: queryFlag });

/**
 * Every integration, or one group's.
 *
 * @param {IntegrationsRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ integrations: unknown[] }>} The integrations
 */
const list = async (ctx, request) => {
  const { group } = validate(listQuery, request.query, 'query');
  const integrations = await listIntegrations(ctx.services, {
    group,
    now: ctx.clock.now(),
  });

  const { role } = authOf(request);
  const visible = visibleTo(integrations, role);
  const items = await Promise.all(
    visible.map(item => withReceipt(ctx, item, role === 'admin'))
  );
  return { integrations: items };
};

/**
 * One integration, as the caller may see it.
 *
 * @param {IntegrationsRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The integration
 */
const show = async (ctx, request) => {
  const { id } = validate(integrationIdParams, request.params, 'params');
  const found = await getIntegration(ctx.services, id, ctx.clock.now());
  const { role } = authOf(request);
  const [visible] = visibleTo([found], role);

  if (!visible) {
    throw notFound(`integration ${id} not found`);
  }

  return withReceipt(ctx, visible, role === 'admin');
};

/**
 * Tests an integration with its own service's test (admin).
 *
 * @param {IntegrationsRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The outcome and the integration
 */
const test = async (ctx, request) => {
  const { id } = validate(integrationIdParams, request.params, 'params');
  const result = await testIntegration(ctx.tests, id);

  await audit(ctx.services, request, {
    action: 'integration.test',
    target: result.integration.id,
    data: { ok: result.ok },
  });

  return result;
};

/**
 * Removes an integration through its own service (admin); refused while in
 * use unless `force` detaches its users. Audited under the group's own
 * action, as its own route would, so one search finds every removal.
 *
 * @param {IntegrationsRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} What was removed and detached
 */
const remove = async (ctx, request) => {
  const { id } = validate(integrationIdParams, request.params, 'params');
  const { force } = validate(removeQuery, request.query, 'query');

  if (id.startsWith('chat:')) {
    assertTokenKeepsChat(authOf(request));
  }

  return ctx.services.kv.transaction(async () => {
    const { removed, action, detached } = await removeIntegration(
      ctx.services,
      id,
      { force, by: actorOf(request).by, now: ctx.clock.now() }
    );

    await audit(ctx.services, request, {
      action,
      target: removed.ref,
      data: {
        integration: removed.id,
        kind: removed.kind,
        name: removed.name,
        force,
        detached: detached.map(user => `${user.kind}:${user.id}`),
      },
    });

    return { id: removed.id, detached };
  });
};

/**
 * Every kind of integration, and the command that adds one.
 *
 * @returns {{ kinds: unknown[] }} The kinds
 */
const kinds = () => ({
  kinds: integrationKinds().map(item => ({ ...item, terms: TERMS[item.kind] })),
});

/** @type {RouteSpec<IntegrationsRouteContext>[]} */
const ROUTES = [
  {
    method: 'POST',
    url: '/integrations/:id/terms',
    preHandler: requireAdmin(),
    /** Renew a receipt for a verified integration.
     * @param {IntegrationsRouteContext} ctx - Services
     * @param {FastifyRequest} request - Owner request
     * @returns {ReturnType<typeof requireTerms>}
     * The renewed acceptance record for the integration.
     */
    handler: async (ctx, request) => {
      termsOwner(request);
      const { id } = validate(integrationIdParams, request.params, 'params');
      const item = await termsTarget(ctx, id);
      const receipt = await requireTerms(ctx.services, request, '', item.kind);
      await recordTerms(ctx.services, receipt, item.ref);
      return receipt;
    },
  },
  {
    method: 'GET',
    url: '/integrations',
    preHandler: requireWholeRead(),
    handler: list,
  },
  {
    method: 'GET',
    url: '/integrations/kinds',
    preHandler: requireRead(),
    handler: kinds,
  },
  {
    method: 'GET',
    url: '/integrations/:id',
    preHandler: requireWholeRead(),
    handler: show,
  },
  {
    method: 'POST',
    url: '/integrations/:id/test',
    preHandler: requireAdmin(),
    handler: test,
  },
  {
    method: 'DELETE',
    url: '/integrations/:id',
    preHandler: requireAdmin(),
    handler: remove,
  },
];

/**
 * The Integrations umbrella under /api/v1/integrations: reads for the read
 * roles, tests and removals for admins. Adding and signing in stay on each
 * group's own routes.
 *
 * @param {FastifyInstance} app - The /api/v1 scope
 * @param {IntegrationsRouteContext} ctx - The module context and the tests'
 * dependencies
 * @returns {void}
 */
export const registerIntegrationRoutes = (app, ctx) => {
  mountRoutes(app, ctx, ROUTES);
};

/** @param {IntegrationsRouteContext} ctx - Services
 * @param {{kind:string,ref:string}} item - Visible integration
 * @param {boolean} admin - Whether to include the person id
 * @returns {Promise<{kind: string, ref: string, acceptance:
 * Awaited<ReturnType<typeof currentReceipt>>}>}
 * The integration annotated with the acceptance visible to this caller.
 */
const withReceipt = async (ctx, item, admin) => {
  const acceptance = await currentReceipt(ctx.services, item, admin);
  return { ...item, acceptance };
};

/** Claude and Codex pools only appear in the Runners section.
 * @param {IntegrationsRouteContext} ctx - Services
 * @param {string} id - Integration or runner pool
 * @returns {Promise<Integration | { kind: string; ref: string; }>}
 * The terms kind and stable reference for the requested resource.
 */
const termsTarget = async (ctx, id) => {
  if (id.startsWith('install:')) {
    const kind = id.slice(8);
    const versions = await ctx.services.terms.versions();
    const pending = await ctx.services.kv.get(
      'integration.review',
      `${kind}:install`
    );
    if (standaloneReviewVersion(versions, kind) || pending?.used) {
      return { kind, ref: 'install' };
    }
  }
  if (id.startsWith('git:')) {
    // A project's own token is no integration, but is reviewed like one.
    const own = await ctx.services.git.listProjectAccounts();
    const held = own.find(account => `git:${account.id}` === id);
    if (held) {
      return { kind: termsKind(held), ref: held.id };
    }
  }
  if (id.startsWith('runner:')) {
    const pool = await ctx.services.runners.getPool(id.slice(7));
    return {
      kind: pool.kind === 'github' ? 'github-actions' : pool.kind,
      ref: pool.id,
    };
  }
  return getIntegration(ctx.services, id, ctx.clock.now());
};
