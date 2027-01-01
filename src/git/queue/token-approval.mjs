// A person's own API token approves a landing as that person, but nothing they
// queued or asked for. Its approval keeps the token where a session's keeps the
// passkey, so an older member, which knows no such passkey, does not count it.

import { orchestratorOfActor } from '#orchestrator/instances.mjs';

import { askedBy } from '../contributors.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Entry, Lane } from './types.d.ts' */

const TOKEN = 'token:';

/** @param {string} id - Token that approves
 * @returns {string} What its approval keeps of it */
export const tokenProof = id => `${TOKEN}${id}`;

/** @param {string} [proof] - What an approval rests on
 * @returns {boolean} Whether it is a token rather than a passkey */
export const isTokenProof = proof => Boolean(proof?.startsWith(TOKEN));

/** @param {string} name - Who queued work or ran it again
 * @returns {boolean} Whether that may be any person: the CLI on the server, a
 * passkey that is gone, or a token with a role */
const unnamed = name =>
  name.startsWith('cli') ||
  name.startsWith('passkey:') ||
  (name.startsWith('token:') && !orchestratorOfActor(name));

/** @param {ModuleContext} ctx - Daemon
 * @param {Pick<Lane,'entries'>} lane - Current queue
 * @param {Entry[]} parts - The work and what it continues or repairs
 * @param {string} by - Person whose token would approve
 * @returns {Promise<string|undefined>} Why no token of theirs may */
export const tokenRefusal = async (ctx, lane, parts, by) => {
  const { names, known, queuedBy } = await askedBy(ctx, lane, parts);
  if (names.includes(by) || queuedBy.includes(by)) {
    return 'You queued this work or asked for it, so no token of yours may approve it.';
  }
  if (
    !known ||
    names.some(name => !name.startsWith('person:')) ||
    queuedBy.some(unnamed)
  ) {
    return 'Nobody can tell who asked for this work, so no token may approve it.';
  }
};

/** Expiry ends no approval, revoking does.
 * @param {ModuleContext} ctx - Daemon
 * @param {Pick<Lane,'entries'>} lane - Current queue
 * @param {Entry[]} parts - The work and what it continues or repairs
 * @param {{by:string,passkey?:string}} given - A token's approval
 * @returns {Promise<boolean>} False once the token is revoked or the work is its person's */
export const tokenStands = async (ctx, lane, parts, { by, passkey }) => {
  const personId = by.slice('person:'.length);
  const held = await ctx.services.tokens.list({ personId });
  const token = held.find(({ id }) => passkey === tokenProof(id));
  if (!token) {
    return false;
  }
  // Losing the owner role revokes no expired token, so ask here too.
  if (token.permissions?.includes('owner')) {
    const { roles } = await ctx.services.people.get(personId);
    if (!roles.includes('owner')) {
      return false;
    }
  } else if (token.access && !token.access.includes('landings:write')) {
    // Its switches were changed since it approved.
    return false;
  }
  const why = await tokenRefusal(ctx, lane, parts, by);
  return !why;
};
