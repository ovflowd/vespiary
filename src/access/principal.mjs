/** @import { Auth } from '#api/types.d.ts' */

/**
 * The identity a caller acts as in records: their person, else the principal
 * behind their token, else the actor label.
 *
 * @param {Auth} auth - Current caller
 * @returns {string} The principal
 */
export const principalOf = auth =>
  auth.personId ?? auth.principal ?? auth.actor;

/**
 * The recipient whose inbox a caller reads.
 *
 * @param {Auth} auth - Current caller
 * @returns {string} The inbox owner
 */
export const inboxOwner = auth =>
  auth.personId ? `person:${auth.personId}` : (auth.tokenId ?? auth.actor);
