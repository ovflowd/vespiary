import { authOf } from '#api/auth/caller.mjs';
import { requireAdmin } from '#api/auth/guard.mjs';
import { whileOwner } from '#api/auth/scope/stream-access.mjs';
import { idParams, validate } from '#api/validation.mjs';
import { conflict, invalid } from '#core/errors.mjs';
import { shellJoin, shellQuote } from '#core/shell.mjs';

import { accountHome } from './accounts.mjs';
import { loginFlowsFor } from './login-cli.mjs';
import { loginStartBody, loginCancelQuery } from './login-schemas.mjs';
import { getProvider } from './registry.mjs';
import { noStore, ownerOf } from './session-routes.mjs';

/** @import { FastifyInstance } from 'fastify' */
/** @import { Account } from '#services/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { NodeLogins } from './node-logins.mjs' */

/**
 * The per-account home a `cli_login` account runs with, the command that
 * signs the CLI in there by hand, and the guided sign-ins it can use. A
 * Claude OAuth token account gets only the guided `setup-token`.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {Account} account - The account to sign in
 * @returns {Promise<Record<string, unknown>>} Home, env, shell command, note
 * and guided sign-ins
 */
export const loginInstructions = async (ctx, account) => {
  const adapter = getProvider(account.provider);
  const flows = loginFlowsFor(account);
  if (account.authKind !== 'cli_login' && flows.length === 0) {
    const credential =
      account.authKind === 'api_key' ? 'an API key' : 'a token';
    throw invalid(`account ${account.id} uses ${credential}`);
  }

  if (!adapter.login) {
    throw invalid(
      `${adapter.label} has no CLI login: add an API key account instead`
    );
  }

  const providers = await ctx.services.settings.get('providers');
  const settings = /** @type {{ command?: string }} */ (
    providers[/** @type {keyof typeof providers} */ (adapter.id)]
  );
  const home = accountHome(ctx.paths.home, account.id);
  const env = adapter.credentialEnvFor('cli_login', null, home);
  const args =
    account.authKind === 'cli_login' ? adapter.login.args : ['setup-token'];
  const prefix = Object.entries(env).map(
    ([name, value]) => `${name}=${shellQuote(value)}`
  );
  /**
   * @param {readonly string[]} flags - Arguments for the selected login method
   * @returns {string} The command line with the login flags shell-quoted.
   */
  const command = flags =>
    [...prefix, shellJoin([settings.command ?? adapter.id, ...flags])].join(
      ' '
    );

  return {
    accountId: account.id,
    provider: adapter.id,
    home,
    env,
    command: command(args),
    note: account.authKind === 'cli_login' ? adapter.login.note : null,
    flows: flows.map(flow => ({
      method: flow.method,
      label: flow.label,
      kind: flow.kind,
      command: command(flow.args),
    })),
    unguided: flows.length === 0 ? (adapter.login.unguided ?? null) : null,
  };
};

/**
 * Mounts the routes that start and stop an account's guided sign-in, admin
 * only.
 *
 * @param {FastifyInstance} app - The API's Fastify instance
 * @param {ModuleContext} ctx - The module context
 * @param {NodeLogins} logins - The sign-ins here and on nodes
 * @returns {void}
 */
export const registerLoginRoutes = (app, ctx, logins) => {
  app.post(
    '/accounts/:id/login',
    { preHandler: requireAdmin() },
    async (request, reply) => {
      const { id } = validate(idParams, request.params);
      const { method, node } = validate(loginStartBody, request.body);
      const account = await ctx.services.accounts.get(id);
      const ready = await ctx.services.accounts.ready(
        account.provider,
        account.id
      );
      if (!ready) {
        throw conflict('Review the account terms in the dashboard');
      }
      const session = await logins.start(account, {
        method,
        node,
        owner: {
          ...ownerOf(request),
          /**
           * @param {() => Promise<unknown>} [store] - What to store meanwhile
           * @returns {Promise<boolean>} Whether they may still do this
           */
          holds: store => whileOwner(ctx.services, authOf(request), store),
        },
      });

      noStore(reply);
      reply.status(201);

      return session;
    }
  );

  // Any admin may stop an account's sign-in, whoever started it, so one
  // whose follower is gone does not hold the account until it times out.
  app.delete(
    '/accounts/:id/login',
    { preHandler: requireAdmin() },
    async (request, reply) => {
      const { id } = validate(idParams, request.params);
      const { node } = validate(loginCancelQuery, request.query);
      const account = await ctx.services.accounts.get(id);

      noStore(reply);

      return logins.cancelAccount(account.id, node);
    }
  );
};
