import { parseJsonOrNull } from '#core/text.mjs';

/** @import { GitAccountRecord } from './types.d.ts' */

/**
 * Include the individual tokens in an OAuth or CLI account's stored JSON.
 *
 * @param {GitAccountRecord} account - The account
 * @param {string | null} secret - Its stored credential
 * @returns {string[]} Values to exclude from diagnostics and URLs
 */
export const knownSecrets = (account, secret) => {
  if (!secret) {
    return [];
  }
  if (account.method !== 'oauth' && account.method !== 'cli') {
    return [secret];
  }
  const data = parseJsonOrNull(secret);
  return [
    secret,
    data?.accessToken,
    data?.refreshToken,
    data?.clientSecret,
  ].filter(value => typeof value === 'string' && value);
};
