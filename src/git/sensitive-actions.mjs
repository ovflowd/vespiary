import { quoted, shown } from '#access/sensitive.mjs';
import { authOf } from '#api/auth/caller.mjs';
import { validate } from '#api/validation.mjs';
import { readWithoutTerms } from '#integrations/terms.mjs';

import {
  accountBody,
  accountPatch,
  deviceBody,
  profileBody,
  profilePatch,
} from './inputs.mjs';
import {
  choosesProjectsAccount,
  removesProjectToken,
  storesProjectToken,
} from './project-accounts.mjs';

/** @import { FastifyRequest } from 'fastify' */
/** @import { z } from 'zod' */
/** @import { SensitiveAction, SensitiveLine } from '#access/sensitive.mjs' */
/** @import { GitRouteContext } from './routes.mjs' */

/** @typedef {(ctx: GitRouteContext, request: FastifyRequest) => Promise<SensitiveAction | null>} ActionReader */

/**
 * Where Git accounts and profiles are on the dashboard. Whoever holds one
 * speaks in its name.
 */
const GIT = /** @type {const} */ ({
  line: 'waysIn',
  page: '/#/integrations/git',
  where: 'Integrations',
});

/**
 * Describe a sensitive change to the account the route changes by id.
 *
 * @param {GitRouteContext} ctx - The route context
 * @param {string} id - The account
 * @param {string} [action] - Words before the account label
 * @returns {Promise<SensitiveAction>} The action
 */
const accountAction = async (
  ctx,
  id,
  action = 'Replace the credential of the Git account'
) => {
  const account = await ctx.services.git.getAccount(id, { idOnly: true });

  return {
    ...GIT,
    sentence: `${action} ${quoted(account.label)}`,
  };
};

/**
 * Adding a Git account, or signing one in again: jobs then speak in its name.
 *
 * @param {z.ZodType} body - The route's body, without its review of terms
 * @returns {ActionReader} The action's reader
 */
export const addsAccount = body => async (ctx, request) => {
  // A token may not, whatever it sends.
  if (authOf(request).via === 'token') {
    return { ...GIT, sentence: 'Add a Git account' };
  }

  const input = /** @type {any} */ (readWithoutTerms(body, request));

  if (input.accountId) {
    return accountAction(ctx, input.accountId);
  }

  const host = input.host ?? new URL(input.baseUrl).host;

  return {
    ...GIT,
    sentence: `Add the Git account ${quoted(input.label)} on ${shown(host)}`,
  };
};

/**
 * Changing an account, which is sensitive with a new credential only.
 *
 * @param {z.ZodType} body - The route's body
 * @param {string} field - The field that holds the credential
 * @returns {ActionReader} The action's reader
 */
export const replacesCredential = (body, field) => async (ctx, request) => {
  const { id = '' } = /** @type {{ id?: string }} */ (request.params);
  const input = /** @type {any} */ (validate(body, request.body, 'body'));

  return input[field] === undefined ? null : accountAction(ctx, id);
};

/**
 * Replacing a credential or allowing CI write grants account authority.
 *
 * @param {z.ZodType<{token:string}|{enableCiWrite:boolean}>} body - Permissions update
 * @returns {ActionReader} The action's reader
 */
export const changesPermissions = body => async (ctx, request) => {
  const { id = '' } = /** @type {{ id?: string }} */ (request.params);
  const input = validate(body, request.body, 'body');
  if ('token' in input) {
    return accountAction(ctx, id);
  }
  return input.enableCiWrite
    ? accountAction(ctx, id, 'Allow CI write for the Git account')
    : null;
};

/**
 * A signing key for a commit profile. A profile without one, a rename and
 * turning signing off add none.
 *
 * @param {z.ZodType} body - The route's body
 * @returns {ActionReader} The action's reader
 */
const addsSigningKey = body => async (ctx, request) => {
  const input = /** @type {any} */ (validate(body, request.body, 'body'));
  const { id } = /** @type {{ id?: string }} */ (request.params ?? {});
  let profile;

  if (id) {
    profile = await ctx.services.git.getProfile(id);
  }

  const signing = input.signing ?? profile?.signing ?? 'none';
  const changed =
    signing !== (profile?.signing ?? 'none') ||
    input.generate ||
    ['privateKey', 'publicKey', 'signerSocket'].some(
      field => input[field] !== undefined && input[field] !== null
    );

  return changed && signing !== 'none'
    ? {
        ...GIT,
        sentence: `Add a signing key to the Git profile ${quoted(profile?.name ?? input.name)}`,
      }
    : null;
};

/**
 * One action's place in a route's spec.
 *
 * @param {ActionReader} action - The action's reader
 * @returns {{ lines: SensitiveLine[], action: ActionReader }} Its line and it
 */
export const waysIn = action => ({ lines: ['waysIn'], action });

/**
 * What the routes of Git accounts and profiles do that is on the list of
 * sensitive actions, by route.
 *
 * @type {Record<string, ReturnType<typeof waysIn> | undefined>}
 */
export const GIT_ACTIONS = {
  'POST /git/accounts': waysIn(addsAccount(accountBody)),
  'PATCH /git/accounts/:id': waysIn(replacesCredential(accountPatch, 'secret')),
  'POST /git/device': waysIn(addsAccount(deviceBody)),
  'PUT /git/mappings/:project/tokens/:use': waysIn(storesProjectToken),
  'DELETE /git/mappings/:project/tokens/:use': waysIn(removesProjectToken),
  'PUT /git/mappings/:project/projects-account': waysIn(choosesProjectsAccount),
  'POST /git/profiles': waysIn(addsSigningKey(profileBody)),
  'PATCH /git/profiles/:id': waysIn(addsSigningKey(profilePatch)),
};
