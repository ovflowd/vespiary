/** @import { Auth } from '#api/types.d.ts' */

/**
 * Who asks for something, as an approval keeps it: a person in a session, and
 * otherwise the token itself. A person may answer what their token asked for,
 * but no program may answer itself.
 *
 * @param {Auth} auth - The caller
 * @returns {string} The person, the token, the MCP client or the actor label
 */
export const askerOf = auth => auth.principal ?? auth.actor;

/**
 * The recipient whose inbox a caller reads.
 *
 * @param {Auth} auth - Current caller
 * @returns {string} The inbox owner
 */
export const inboxOwner = auth =>
  auth.personId ? `person:${auth.personId}` : (auth.tokenId ?? auth.actor);
