/** @import { ApiToken } from '#services/models.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Requester } from './types.d.ts' */

/**
 * Who is asking, as a queued drop keeps it: enough to tell later whether
 * they still may.
 *
 * @param {{ actor: string, tokenId?: string | null, scope?: string | null, personId?: string | null }}
 * auth - The caller
 * @param {string} via - How it called: socket, token, web or mcp
 * @returns {Requester} The requester
 */
export const requesterOf = (auth, via) => ({
  actor: auth.actor,
  via,
  tokenId: auth.tokenId ?? null,
  scope: auth.scope ?? null,
  personId: auth.personId ?? null,
});

/**
 * Whether a token still works: not revoked, not expired.
 *
 * @param {ApiToken} token - The token
 * @param {number} now - The current time
 * @returns {boolean} True while it works
 */
const live = (token, now) =>
  !token.revoked && (token.expiresAt === null || token.expiresAt > now);

/**
 * Whether the token a drop was queued with still may act: the token itself,
 * or, for a scope whose token is replaced on each start (an orchestrator's),
 * a live token of that scope.
 *
 * @param {Pick<ModuleContext, 'services' | 'clock'>} ctx - The module context
 * @param {Requester} by - The requester
 * @returns {Promise<boolean>} True while it may
 */
const tokenAllowed = async (ctx, by) => {
  const now = ctx.clock.now();
  const id = /** @type {string} */ (by.tokenId);
  const working = await ctx.services.tokens.lookup(id);

  if (working) {
    return true;
  }

  const own = await ctx.services.tokens.get(id).catch(() => null);

  if (!by.scope || !own) {
    return false;
  }

  const tokens = await ctx.services.tokens.list();

  return tokens.some(
    token =>
      token.scope === by.scope && token.role === own.role && live(token, now)
  );
};

/**
 * Whether whoever queued a drop still may drop files: their token is not
 * revoked or expired (an orchestrator's scope still has a token), their
 * person is still an owner. The local socket always may.
 *
 * @param {Pick<ModuleContext, 'services' | 'clock'>} ctx - The module context
 * @param {Requester} by - The requester
 * @returns {Promise<boolean>} True while they may
 */
export const requesterAllowed = async (ctx, by) => {
  if (by.tokenId) {
    const allowed = await tokenAllowed(ctx, by);

    return allowed;
  }

  if (by.personId) {
    const person = await ctx.services.people.get(by.personId).catch(() => null);

    return Boolean(person?.roles.includes('owner'));
  }

  return true;
};
