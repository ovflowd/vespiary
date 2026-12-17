/** @import { Services } from '#services/types.d.ts' */

/**
 * Removes a pool and revokes the tokens its slots were given, which would
 * otherwise outlive it. `runners rm` and the Integrations page both remove
 * pools through here.
 *
 * @param {Pick<Services, 'runners' | 'tokens'>} services - Pools and tokens
 * @param {string} poolId - The pool
 * @param {{ deleteSecret?: boolean }} [options] - Also delete its secret
 * @returns {Promise<void>}
 */
export const removePoolAndTokens = async (services, poolId, options = {}) => {
  const { tokenScopes } = await services.runners.removePool(poolId, options);

  for (const scope of tokenScopes) {
    await services.tokens.revokeScope(scope);
  }
};
