import { audit } from '#api/audit.mjs';
import { validate } from '#api/validation.mjs';
import { invalid } from '#core/errors.mjs';
import { requireTerms, recordTerms } from '#integrations/terms.mjs';
import { createManagedAccount } from '#src/githosts/sign-in.mjs';

import { testAccount } from './checks.mjs';
import { cliLoginDir, cliLoginName, removeCliLoginDir } from './cli-login.mjs';
import { accountBody, accountInput, accountPatch } from './inputs.mjs';
import { accountView } from './job-tools.mjs';
import { keyTools } from './keys.mjs';
import { checkDeps, idParams } from './manage-inputs.mjs';

/** @import { FastifyReply, FastifyRequest } from 'fastify' */
/** @import { z } from 'zod' */
/** @import { GitRouteContext } from './routes.mjs' */

/**
 * Creates the account: a managed connection, or a token, App key or SSH key.
 * The host and ssh-keygen are asked before `store` opens its transaction.
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {z.output<typeof accountBody>} body - The validated body
 * @param {{body:unknown, store:(input:any,state?:any)=>Promise<unknown>}} given
 * - The request's body as sent, and what writes the account
 * @returns {Promise<unknown>} What `store` returned
 */
const createAccount = async (ctx, body, { body: sent, store }) => {
  if (body.permissions) {
    return createManagedAccount(ctx, body, store);
  }
  const input = await accountInput(keyTools(ctx.host), sent);
  return store(input);
};

/**
 * Adds an account (admin): a token, App key or SSH key, which never comes
 * back.
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<unknown>} The account (201)
 */
export const addAccount = async (ctx, request, reply) => {
  const receipt = await requireTerms(ctx.services, request, '/git/accounts');
  const body = validate(accountBody, request.body, 'body');
  /**
   * Safe beside another call: `createAccount` checks the label inside this
   * transaction, and nothing else here depends on what was read before it.
   *
   * @param {any} input - The verified account
   * @param {any} [state] - A managed connection's grant
   * @returns {Promise<unknown>} The account as callers see it
   */
  const store = (input, state) =>
    ctx.services.kv.transaction(async () => {
      const account = await ctx.services.git.createAccount(input, state);
      const { label, host, method } = account;
      await recordTerms(ctx.services, receipt, account.id);
      await audit(ctx.services, request, {
        action: 'git.account.create',
        target: account.id,
        data: { label, host, method },
      });
      reply.status(201);

      return accountView(account);
    });
  return createAccount(ctx, body, { body: request.body, store });
};

/**
 * Changes an account (admin).
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The account
 */
export const updateAccount = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const patch = validate(accountPatch, request.body, 'body');
  if (patch.secret !== undefined) {
    const current = await ctx.services.git.getAccount(id);
    if (current.method === 'cli') {
      throw invalid(
        `${current.label} holds a gh or glab sign-in: sign it in again instead`
      );
    }
  }

  return ctx.services.kv.transaction(async () => {
    const account = await ctx.services.git.updateAccount(id, patch);
    await audit(ctx.services, request, {
      action: 'git.account.update',
      target: account.id,
      data: { fields: Object.keys(patch) },
    });

    return accountView(account);
  });
};

/**
 * Removes an account and its secret (admin), and a gh or glab account's
 * login.
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<void>}
 */
export const removeAccount = async (ctx, request, reply) => {
  const { id } = validate(idParams, request.params, 'params');
  const account = await ctx.services.git.getAccount(id, { idOnly: true });
  const login = await cliLoginName(ctx.services, account);
  await ctx.services.kv.transaction(async () => {
    await ctx.services.git.removeAccount(account.id, { idOnly: true });
    const entry = { action: 'git.account.delete', target: id };
    await audit(ctx.services, request, entry);
  });
  if (login) {
    await removeCliLoginDir(cliLoginDir(ctx.paths.home, login));
  }
  reply.status(204);
};

/**
 * Tests an account against its host.
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The check
 */
export const testAccountRoute = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const check = await testAccount(checkDeps(ctx), id);

  return check;
};

/**
 * Lists accounts.
 *
 * @param {GitRouteContext} ctx - The route context
 * @returns {Promise<unknown>} The accounts
 */
export const listAccounts = async ctx => {
  const accounts = await ctx.services.git.listAccounts();

  return { accounts: accounts.map(accountView) };
};
