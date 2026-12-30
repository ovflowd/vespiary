import { quoted, shown } from '#access/sensitive.mjs';
import { audit } from '#api/audit.mjs';
import { authOf } from '#api/auth/caller.mjs';
import { requireSelf } from '#api/auth/guard.mjs';
import { idParams, validate } from '#api/validation.mjs';
import { signInQr, signInQrQuery } from '#core/qr.mjs';
import {
  readWithoutTerms,
  recordTerms,
  requireTerms,
} from '#integrations/terms.mjs';
import { nameInput } from '#services/git-personal.mjs';

import { removeCliLogins } from './cli-login.mjs';
import {
  connectBody,
  nameDefaultBody,
  ownGit,
  ownHost,
  prepareAccount,
  prepareRenewal,
  renewBody,
  signInBody,
  testOwnAccount,
} from './personal.mjs';

/** @import { FastifyReply, FastifyRequest } from 'fastify' */
/** @import { z } from 'zod' */
/** @import { SensitiveAction } from '#access/sensitive.mjs' */
/** @import { RouteSpec } from '#api/types.d.ts' */
/** @import { GitRouteContext } from './routes.mjs' */

/** Where a person's own Git accounts are on the dashboard. */
const OWN = /** @type {const} */ ({
  line: 'waysIn',
  page: '/#/profile/git',
  where: 'Profile',
});

/**
 * The person a request is from. `requireSelf` let nobody else in.
 *
 * @param {FastifyRequest} request - The request
 * @returns {string} Their id
 */
const selfOf = request => String(authOf(request).personId);

/**
 * Everything Git a person stored, and the hosts they can connect.
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The accounts, names and hosts
 */
const overview = (ctx, request) => ownGit(ctx.services, selfOf(request));

/**
 * Reviews the terms of a host. Its type is Vespiary's to say, not the
 * request's.
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request, which keeps the rest of its
 * body
 * @param {z.ZodType<{ host: string }>} body - The route's body
 * @returns {Promise<{ target: Awaited<ReturnType<typeof ownHost>>, receipt: Awaited<ReturnType<typeof requireTerms>> }>}
 * The host and the receipt
 */
const reviewHost = async (ctx, request, body) => {
  const { host } = readWithoutTerms(body, request);
  const target = await ownHost(ctx.services, host);
  const receipt = await requireTerms(
    ctx.services,
    request,
    '',
    target.hostType === 'generic' ? 'git' : target.hostType
  );

  return { target, receipt };
};

/**
 * Connects an account with a token or an SSH key.
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<unknown>} The person's Git, with the account (201)
 */
const connect = async (ctx, request, reply) => {
  const { receipt } = await reviewHost(ctx, request, connectBody);
  const body = validate(connectBody, request.body, 'body');
  const personId = selfOf(request);
  const git = ctx.services.git.of(personId);
  const given = await git.passkeyGiven();
  const { input, identity } = await prepareAccount(ctx, body);
  const id = await ctx.services.kv.transaction(async () => {
    await git.assertPasskeysSame(given);
    const account = await git.createAccount(input);

    if (identity) {
      await git.recordAccountCheck(account.id, identity);
    }

    await recordTerms(ctx.services, receipt, account.id);
    await audit(ctx.services, request, {
      action: 'git.personal.connect',
      target: account.id,
      data: { host: account.host, method: account.method },
    });

    return account.id;
  });
  const own = await ownGit(ctx.services, personId);
  reply.status(201);

  return { ...own, id };
};

/**
 * Gives an account a new token, or makes it the one jobs use on its host.
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The person's Git
 */
const change = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const { token } = validate(renewBody, request.body, 'body');
  const personId = selfOf(request);
  const git = ctx.services.git.of(personId);

  if (token === undefined) {
    await git.makeDefault('account', id);
  } else {
    const account = await git.getAccount(id, { idOnly: true });
    const identity = await prepareRenewal(ctx, account, token);
    await ctx.services.kv.transaction(async () => {
      await git.updateAccount(id, { secret: token });

      if (identity) {
        await git.recordAccountCheck(id, identity);
      }

      await audit(ctx.services, request, {
        action: 'git.personal.renew',
        target: id,
        data: { host: account.host, method: account.method },
      });
    });
  }

  return ownGit(ctx.services, personId);
};

/**
 * Removes one of a person's accounts, for them or for an owner.
 *
 * @param {Pick<GitRouteContext, 'services' | 'paths'>} ctx - The route context
 * @param {FastifyRequest} request - The request, for the audit log
 * @param {{ personId: string, id: string }} item - Whose, and which
 * @returns {Promise<void>}
 */
export const removeOwnAccount = async (ctx, request, { personId, id }) => {
  const git = ctx.services.git.of(personId);
  const { account, logins } = await ctx.services.kv.transaction(async () => {
    const removed = await git.disconnect(id);
    const { host, method } = removed.account;
    await audit(ctx.services, request, {
      action: 'git.personal.remove',
      target: id,
      data: { host, method, personId },
    });

    return removed;
  });

  if (account.method === 'cli') {
    await removeCliLogins(ctx.paths.home, logins);
  }
};

/**
 * Removes an account of the caller.
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<void>}
 */
const remove = async (ctx, request, reply) => {
  const { id } = validate(idParams, request.params, 'params');
  await removeOwnAccount(ctx, request, { personId: selfOf(request), id });
  reply.status(204);
};

/**
 * Asks an account's host about it.
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The check
 */
const test = (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');

  return testOwnAccount(ctx, selfOf(request), id);
};

/**
 * The session a sign-in belongs to: nobody else can go on with it.
 *
 * @param {FastifyRequest} request - The request
 * @returns {string} The key
 */
const sessionOf = request => {
  const { sessionKey, personId } = authOf(request);

  return `self:${personId}:${sessionKey}`;
};

/**
 * Starts a sign-in with gh or glab, for a new account or one to sign in again.
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<unknown>} The code to enter (201)
 */
const startSignIn = async (ctx, request, reply) => {
  const { target, receipt } = await reviewHost(ctx, request, signInBody);
  const { label } = validate(signInBody, request.body, 'body');
  const personId = selfOf(request);
  const given = await ctx.services.git.of(personId).passkeyGiven();
  const session = await ctx.devices.start(
    {
      receipt,
      key: sessionOf(request),
      actor: authOf(request).actor,
      personId,
      given,
    },
    {
      ...target,
      // Only GitHub and GitLab have a sign-in with a code; others are refused.
      hostType: /** @type {'github' | 'gitlab'} */ (target.hostType),
      label,
      method: 'cli',
      emails: true,
    }
  );
  reply.header('cache-control', 'no-store');
  reply.status(201);

  return session;
};

/**
 * Where a sign-in is.
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<unknown>} The session
 */
const pollSignIn = (ctx, request, reply) => {
  reply.header('cache-control', 'no-store');
  const { id } = validate(idParams, request.params, 'params');

  return ctx.devices.pollNow(id, sessionOf(request));
};

/**
 * The QR code of a sign-in's link.
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<unknown>} The link and its code
 */
const signInCode = (ctx, request, reply) => {
  const { id } = validate(idParams, request.params, 'params');
  const { format } = validate(signInQrQuery, request.query, 'query');
  reply.header('cache-control', 'no-store');

  return signInQr(ctx.devices.link(id, sessionOf(request)), format);
};

/**
 * Cancels a sign-in.
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {unknown} The session
 */
const cancelSignIn = (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');

  return ctx.devices.cancel(id, sessionOf(request));
};

/**
 * Adds a name to commit as.
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<unknown>} The person's Git (201)
 */
const addName = async (ctx, request, reply) => {
  const body = validate(nameInput, request.body, 'body');
  const personId = selfOf(request);
  const profile = await ctx.services.git.of(personId).addName(body);
  await audit(ctx.services, request, {
    action: 'git.personal.name.add',
    target: profile.id,
  });
  const own = await ownGit(ctx.services, personId);
  reply.status(201);

  return own;
};

/**
 * Makes a name the one jobs commit as.
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The person's Git
 */
const preferName = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  validate(nameDefaultBody, request.body, 'body');
  const personId = selfOf(request);
  await ctx.services.git.of(personId).makeDefault('profile', id);

  return ownGit(ctx.services, personId);
};

/**
 * Removes a name to commit as.
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<void>}
 */
const removeName = async (ctx, request, reply) => {
  const { id } = validate(idParams, request.params, 'params');
  await ctx.services.git.of(selfOf(request)).removeProfile(id);
  await audit(ctx.services, request, {
    action: 'git.personal.name.remove',
    target: id,
  });
  reply.status(204);
};

/**
 * What connecting an account does, for the passkey prompt.
 *
 * @param {z.ZodType<{ label: string, host: string }>} body - The route's body
 * @returns {(ctx: GitRouteContext, request: FastifyRequest) => SensitiveAction}
 * The action's reader
 */
const connects = body => (_ctx, request) => {
  const { label, host } = readWithoutTerms(body, request);

  return {
    ...OWN,
    sentence: `Connect your own Git account ${quoted(label)} on ${shown(host)}`,
  };
};

/**
 * What a new token does. Choosing the default needs no passkey.
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<SensitiveAction | null>} The action
 */
const renews = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const { token } = validate(renewBody, request.body, 'body');
  const account = await ctx.services.git
    .of(selfOf(request))
    .getAccount(id, { idOnly: true });

  return token === undefined
    ? null
    : {
        ...OWN,
        sentence: `Renew the token of your own Git account ${quoted(account.label)}`,
      };
};

const PATH = '/auth/profile/git';

/**
 * A person's own Git accounts and names. Every route is for their dashboard
 * session alone: owners, tokens, agents and the command on the server have no
 * way in, and none takes a person's id.
 *
 * @returns {RouteSpec<GitRouteContext>[]} The routes
 */
export const personalRoutes = () => {
  const self = requireSelf();

  return /** @type {Omit<RouteSpec<GitRouteContext>, 'preHandler'>[]} */ ([
    { method: 'GET', url: PATH, handler: overview },
    {
      method: 'POST',
      url: `${PATH}/accounts`,
      sensitive: { lines: ['waysIn'], action: connects(connectBody) },
      handler: connect,
    },
    {
      method: 'PATCH',
      url: `${PATH}/accounts/:id`,
      sensitive: { lines: ['waysIn'], action: renews },
      handler: change,
    },
    { method: 'DELETE', url: `${PATH}/accounts/:id`, handler: remove },
    { method: 'POST', url: `${PATH}/accounts/:id/test`, handler: test },
    {
      method: 'POST',
      url: `${PATH}/device`,
      sensitive: { lines: ['waysIn'], action: connects(signInBody) },
      handler: startSignIn,
    },
    { method: 'POST', url: `${PATH}/device/:id/poll`, handler: pollSignIn },
    { method: 'GET', url: `${PATH}/device/:id/qr`, handler: signInCode },
    { method: 'DELETE', url: `${PATH}/device/:id`, handler: cancelSignIn },
    { method: 'POST', url: `${PATH}/profiles`, handler: addName },
    { method: 'PATCH', url: `${PATH}/profiles/:id`, handler: preferName },
    { method: 'DELETE', url: `${PATH}/profiles/:id`, handler: removeName },
  ]).map(route => ({ ...route, preHandler: self }));
};
