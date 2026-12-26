import { quoted } from '#access/sensitive.mjs';
import { removeCliLogins } from '#git/cli-login.mjs';

import { audit } from '../audit.mjs';
import { validate } from '../validation.mjs';
import { authOf } from './caller.mjs';
import { toPasskey, giverOf, gitRemoved } from './passkeys.mjs';
import { clearSessionCookies } from './relying-party.mjs';
import { isPerson } from './rights.mjs';
import { passkeyParams, passkeyUpdateBody } from './schemas.mjs';

/** @import { FastifyReply, FastifyRequest } from 'fastify' */
/** @import { SensitiveAction } from '#access/sensitive.mjs' */
/** @import { AuthContext } from './types.d.ts' */

/**
 * Lists the registered passkeys, marking the caller's own.
 *
 * @param {AuthContext} ctx - The auth route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ passkeys: ReturnType<typeof toPasskey>[] }>} The passkeys
 */
export const listPasskeys = async (ctx, request) => {
  const credentials = await ctx.services.webSessions.listCredentials();

  return {
    passkeys: credentials.map(credential =>
      toPasskey(credential, request.auth?.credentialId)
    ),
  };
};

/**
 * Removes a passkey. From the dashboard, the last one cannot go: that would
 * lock everybody out. The CLI's socket may, since it can always invite again.
 *
 * @param {AuthContext} ctx - The auth route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<void>}
 */
export const removePasskey = async (ctx, request, reply) => {
  const { id } = validate(passkeyParams, request.params, 'params');
  const auth = authOf(request);
  const removed = await ctx.services.webSessions.removeCredential(id, {
    keepLast: isPerson(auth),
  });

  await audit(ctx.services, request, {
    action: 'auth.passkey.remove',
    target: id,
    data: { label: removed.userLabel, person: removed.personName },
  });

  if (auth.via === 'web' && auth.credentialId === id) {
    clearSessionCookies(request, reply);
  }

  reply.status(204);
};

/**
 * Moving a passkey lets its holder sign in as somebody else; a new name
 * changes nothing.
 *
 * @param {AuthContext} ctx - The auth route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<SensitiveAction | null>} The action
 */
export const movesPasskey = async (ctx, request) => {
  const { id } = validate(passkeyParams, request.params, 'params');
  const body = validate(passkeyUpdateBody, request.body, 'body');

  if (body.person === undefined) {
    return null;
  }

  const passkey = await ctx.services.webSessions.getCredential(id);
  const person = await ctx.services.people.get(body.person);
  const from = passkey?.personName ? ` from ${passkey.personName}` : '';

  return {
    line: 'waysIn',
    sentence: `Move the passkey ${quoted(passkey?.userLabel ?? id)}${from} to ${person.name}`,
  };
};

/**
 * Renames a passkey, or gives it to another person, by id, name or alias.
 *
 * @param {AuthContext} ctx - The auth route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<ReturnType<typeof toPasskey>>} The passkey
 */
export const updatePasskey = async (ctx, request) => {
  const { id } = validate(passkeyParams, request.params, 'params');
  const body = validate(passkeyUpdateBody, request.body, 'body');
  let person;

  if (body.person !== undefined) {
    person = await ctx.services.people.get(body.person);
  }

  const auth = authOf(request);
  const { before, after, git } =
    await ctx.services.webSessions.updateCredential(
      id,
      { userLabel: body.label, personId: person?.id },
      { keepLast: isPerson(auth), by: giverOf(auth) }
    );
  await removeCliLogins(ctx.paths.home, git.logins);

  // Sessions are audited as `passkey:<label>`: the old name and person keep
  // earlier entries readable after a rename or a move.
  await audit(ctx.services, request, {
    action: 'auth.passkey.update',
    target: id,
    data: {
      label: after.userLabel,
      person: after.personName,
      personId: after.personId,
      from: {
        label: before.userLabel,
        person: before.personName,
        personId: before.personId,
      },
      ...gitRemoved(git),
    },
  });

  return toPasskey(after, request.auth?.credentialId);
};
