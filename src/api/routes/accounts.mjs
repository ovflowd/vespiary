import { z } from 'zod';

import { requireTerms, recordTerms } from '#integrations/terms.mjs';
import { noteAccount } from '#providers/primary-accounts.mjs';

import { audit } from '../audit.mjs';
import { requireAdmin, requireRead } from '../auth/guard.mjs';
import { mountRoutes } from '../mount-routes.mjs';
import { idParams, validate } from '../validation.mjs';

/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import { RouteContext, RouteSpec } from '../types.d.ts' */

export const listQuery = z.object({ provider: z.string().min(1).optional() });

/**
 * Lists provider accounts, optionally of one provider.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ accounts: unknown[] }>} The accounts
 */
const listAccounts = async (ctx, request) => {
  const query = validate(listQuery, request.query, 'query');
  const accounts = await ctx.services.accounts.shares({
    provider: query.provider,
  });

  return { accounts };
};

/**
 * An account by id, without its secret.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The account
 */
const getAccount = (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');

  return ctx.services.accounts.get(id);
};

/**
 * Creates an account; the service validates the body.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<unknown>} The account (201)
 */
const createAccount = async (ctx, request, reply) => {
  const receipt = await requireTerms(ctx.services, request, '/accounts');
  return ctx.services.kv.transaction(async () => {
    const account = await ctx.services.accounts.create(
      /** @type {any} */ (request.body ?? {})
    );

    await recordTerms(ctx.services, receipt, account.id);
    await audit(ctx.services, request, {
      action: 'account.create',
      target: account.id,
      data: {
        provider: account.provider,
        label: account.label,
        authKind: account.authKind,
      },
    });

    reply.status(201);

    return account;
  });
};

/**
 * Updates an account; the service validates the body.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The account
 */
const updateAccount = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const body = /** @type {Record<string, unknown>} */ (request.body ?? {});
  return ctx.services.kv.transaction(async () => {
    const account = await ctx.services.accounts.update(
      id,
      /** @type {any} */ (body)
    );

    if (body.enabled === false) {
      // One from this node's primary may be off already, by the primary. From
      // now on it stays off when the primary switches it on again.
      await noteAccount(ctx.services, id, { off: false });
    }

    await audit(ctx.services, request, {
      action: 'account.update',
      target: id,
      data: body,
    });

    return account;
  });
};

/**
 * Deletes an account (admin only) and audits it.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<void>}
 */
const deleteAccount = async (ctx, request, reply) => {
  const { id } = validate(idParams, request.params, 'params');

  return ctx.services.kv.transaction(async () => {
    await ctx.services.accounts.remove(id);
    await audit(ctx.services, request, {
      action: 'account.delete',
      target: id,
    });

    reply.status(204);
  });
};

/**
 * Checks that an account's credentials work.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ ok: boolean }>} The test result
 */
const testAccount = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const result = await ctx.services.accounts.test(id);

  await audit(ctx.services, request, {
    action: 'account.test',
    target: id,
    data: { ok: result.ok },
  });

  return result;
};

/** @type {RouteSpec[]} */
const ROUTES = [
  {
    method: 'GET',
    url: '/accounts',
    preHandler: requireRead(),
    handler: listAccounts,
  },
  {
    method: 'GET',
    url: '/accounts/:id',
    preHandler: requireRead(),
    handler: getAccount,
  },
  {
    method: 'POST',
    url: '/accounts',
    preHandler: requireAdmin(),
    handler: createAccount,
  },
  {
    method: 'PATCH',
    url: '/accounts/:id',
    preHandler: requireAdmin(),
    handler: updateAccount,
  },
  {
    method: 'DELETE',
    url: '/accounts/:id',
    preHandler: requireAdmin(),
    handler: deleteAccount,
  },
  {
    method: 'POST',
    url: '/accounts/:id/test',
    preHandler: requireAdmin(),
    handler: testAccount,
  },
];

/**
 * Provider accounts: reads for the read roles, changes for admins.
 *
 * @param {FastifyInstance} app - The /api/v1 scope
 * @param {RouteContext} ctx - The route context
 * @returns {Promise<void>}
 */
export const registerAccountRoutes = async (app, ctx) => {
  mountRoutes(app, ctx, ROUTES);
};
