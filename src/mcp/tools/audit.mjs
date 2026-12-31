import { OAUTH_SCOPE_PREFIX } from '#api/auth/oauth/constants.mjs';

/** @import { Auth } from '#api/types.d.ts' */
/** @import { McpClient, ToolCall } from '../types.d.ts' */

/**
 * The OAuth client a caller's token was issued to.
 *
 * @param {Pick<Auth, 'scope'>} auth - The caller
 * @returns {string | null} The client id, or null for any other caller
 */
const oauthClientOf = auth =>
  auth.scope?.startsWith(OAUTH_SCOPE_PREFIX)
    ? auth.scope.slice(OAUTH_SCOPE_PREFIX.length)
    : null;

/**
 * Who called, for an audit entry: the MCP client when it is known (its
 * `clientInfo` in a session, else its user agent), and the OAuth client id
 * its token was issued to, since names are the clients' own word.
 *
 * @param {Pick<Auth, 'scope'>} auth - The caller
 * @param {McpClient | null | undefined} client - The client
 * @returns {Record<string, unknown>} The fields to add, possibly none
 */
export const callerData = (auth, client) => {
  const oauthClient = oauthClientOf(auth);

  return {
    ...(client ? { client } : {}),
    ...(oauthClient ? { oauthClient } : {}),
  };
};

/**
 * Records what a tool did in the audit log, with the client that did it.
 *
 * @param {ToolCall} call - The caller and the services
 * @param {string} action - The audited action
 * @param {string | null} target - What it acted on
 * @param {Record<string, unknown>} [data] - Details
 * @returns {Promise<void>}
 */
export const audit = async (call, action, target, data) => {
  const caller = callerData(call.auth, call.client);

  await call.services.audit.record({
    actor: call.auth.actor,
    actorPersonId: call.auth.personId,
    tokenId: call.auth.tokenId,
    via: 'mcp',
    action,
    target,
    data: Object.keys(caller).length > 0 ? { ...data, ...caller } : data,
  });
};
