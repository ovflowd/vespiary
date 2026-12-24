import { SERVER } from '#services/git-personal.mjs';

import { sessionPerson } from '../helpers.mjs';

/** @import { FastifyRequest } from 'fastify' */
/** @import { Person, WebAuthnCredential } from '#services/types.d.ts' */
/** @import { Auth } from '../types.d.ts' */
/** @import { GitGone } from '#services/git-personal.mjs' */
/** @import { AuthContext, Ceremony } from './types.d.ts' */

/**
 * Who gives somebody a passkey, or a link that adds one.
 *
 * @param {Auth | null} auth - The caller
 * @returns {string | null} A person in their own session, or the command on the
 * server; null for anybody else
 */
export const giverOf = auth =>
  auth?.via === 'socket' ? SERVER : sessionPerson(auth);

/**
 * What the audit log says of Git accounts that went with something else.
 *
 * @param {GitGone | undefined} git - What went
 * @returns {{ gitAccountsRemoved?: number }} How many, if any
 */
export const gitRemoved = git =>
  git?.accounts ? { gitAccountsRemoved: git.accounts } : {};

/**
 * A passkey as the API shows it, with the person it belongs to.
 *
 * @param {WebAuthnCredential} credential - The stored credential
 * @param {string | null | undefined} currentId - The passkey of the caller's
 * session, if any
 * @returns
 * {{ id: string, label: string, person: { id: string, name: string } | null, transports: unknown, aaguid: string | null, createdAt: number, lastUsedAt: number | null, current: boolean }}
 * The public view
 */
export const toPasskey = (credential, currentId) => ({
  id: credential.id,
  label: credential.userLabel,
  person: credential.personId
    ? { id: credential.personId, name: credential.personName ?? '' }
    : null,
  transports: credential.transports,
  aaguid: credential.aaguid,
  createdAt: credential.createdAt,
  lastUsedAt: credential.lastUsedAt,
  current: credential.id === currentId,
});

/**
 * Records the new passkey, and the owner it added, in the audit log.
 *
 * @param {AuthContext} ctx - The auth route context
 * @param {FastifyRequest} request - The verify request
 * @param
 * {{ credential: WebAuthnCredential, person: Person, created: boolean, purpose: Ceremony['purpose'], git?: GitGone }}
 * added - The new passkey, its person, whether they were added, why it was
 * registered, and what went of the person's Git accounts because of it
 * @returns {Promise<void>}
 */
export const recordPasskey = async (ctx, request, added) => {
  const { credential, person } = added;
  const actor =
    request.auth?.role === 'admin'
      ? request.auth.actor
      : `passkey:${credential.userLabel}`;
  const actorPersonId =
    request.auth?.role === 'admin' ? request.auth.personId : person.id;
  const via = request.auth?.via ?? 'web';

  if (added.created) {
    await ctx.services.audit.record({
      actor,
      actorPersonId,
      via,
      action: 'person.create',
      target: person.id,
      data: { name: person.name, roles: person.roles, purpose: added.purpose },
    });
  }

  await ctx.services.audit.record({
    actor,
    actorPersonId,
    via,
    action: 'auth.passkey.add',
    target: credential.id,
    data: {
      label: credential.userLabel,
      purpose: added.purpose,
      person: person.name,
      personId: person.id,
      ...gitRemoved(added.git),
    },
  });
};
