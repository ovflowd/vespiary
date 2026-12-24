import { conflict } from '#core/errors.mjs';

/** @import { ServiceDeps } from './types.d.ts' */

/**
 * Refuses a label an account of the provider has already, in words for the
 * person who typed it instead of the name of a database index.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} provider - The provider
 * @param {string | undefined} label - The label wanted, if any
 * @param {string} [current] - The label the account has
 * @returns {Promise<void>}
 */
export const refuseTakenLabel = async ({ store }, provider, label, current) => {
  if (label === undefined || label === current) {
    return;
  }

  const existing = await store.get(
    'SELECT id FROM accounts WHERE provider = ? AND label = ?',
    [provider, label]
  );

  if (existing) {
    throw conflict(`account ${provider}/${label} already exists`);
  }
};
