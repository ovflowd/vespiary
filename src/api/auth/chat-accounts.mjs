import { forbidden } from '#core/errors.mjs';
import { newIds } from '#services/identity-names.mjs';

/** @import { Identities, Person } from '#services/types.d.ts' */
/** @import { Auth, RouteContext } from '../types.d.ts' */

/*
 * A chat account acts as its person, so only a message from that account
 * proves whose it is. The config file and the CLI on the server, which has the
 * whole server, are the only ways to write an id down.
 */

/**
 * Removing an account is for an owner in person: no token may.
 *
 * @param {Auth | undefined} auth - The caller
 * @returns {void}
 * @throws {VespiaryError} `E_FORBIDDEN`
 */
export const assertMayRemoveChats = auth => {
  if (auth?.via !== 'web' && auth?.via !== 'socket') {
    throw forbidden(
      'no token can remove a chat account: an owner does it on the dashboard, or with the CLI on the server'
    );
  }
};

/**
 * Refuses a change that gives a person a chat id they do not have, and one
 * that takes an id away with a token. Sending one they hold in another
 * spelling passes.
 *
 * @param {Auth | undefined} auth - The caller, none on a public route
 * @param {Identities} before - The ids the person has
 * @param {Identities} after - Those they would have
 * @returns {void}
 * @throws {VespiaryError} `E_FORBIDDEN`
 */
export const assertChatAccountChange = (auth, before, after) => {
  if (newIds(before, after) && auth?.via !== 'socket') {
    throw forbidden(
      'nobody can type in a chat account here: its person links it by sending `/link <code>` from it'
    );
  }

  if (newIds(after, before)) {
    assertMayRemoveChats(auth);
  }
};

/**
 * Refuses a link code for somebody else to whoever is no owner, before the
 * person is looked up, so that no answer says who there is.
 *
 * @param {Auth} auth - The caller
 * @param {string} id - The person the code is for
 * @returns {void}
 * @throws {VespiaryError} `E_FORBIDDEN`
 */
export const assertOwnOrOwner = (auth, id) => {
  if (auth.role !== 'admin' && id !== auth.personId) {
    throw forbidden('you can only make a link code for yourself');
  }
};

/**
 * The check inside making a link code: whoever can sign in makes their own, or
 * the owner holding the code could send it and be taken for them.
 *
 * @param {RouteContext} ctx - The route context
 * @param {Auth} auth - The caller
 * @returns {(person: Person) => Promise<void>} The check
 */
export const ownLinkCode = (ctx, auth) => async person => {
  if (auth.via === 'socket' || person.id === auth.personId) {
    return;
  }

  const passkeys = await ctx.services.webSessions.listCredentials({
    personId: person.id,
  });

  if (passkeys.length > 0) {
    throw forbidden(
      `${person.name} can sign in, so only they can make their link code, on the dashboard under Profile`
    );
  }
};
