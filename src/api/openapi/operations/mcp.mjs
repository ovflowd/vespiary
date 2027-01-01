import { JSONRPCMessageSchema } from '@modelcontextprotocol/sdk/types.js';

import { metadataSchema } from '#api/auth/oauth/clients.mjs';
import {
  MAX_CLIENTS,
  PATHS,
  REGISTER_RATE_LIMIT,
} from '#api/auth/oauth/constants.mjs';
import {
  authorizeQuery,
  consentForm,
  revokeForm,
  tokenForm,
} from '#api/auth/oauth/forms.mjs';
import { idParams } from '#api/validation.mjs';

import { V1 } from '../constants.mjs';
import { ADMIN, MCP, PUBLIC } from '../roles.mjs';
import { hidden } from './root.mjs';

/** @import { Operation } from '../types.d.ts' */

const CLIENT_AUTH =
  'A confidential client authenticates with its `client_id` and `client_secret` in the form or with HTTP Basic, as it registered; a public one sends its `client_id` alone.';

/**
 * A metadata document, which any client may read.
 *
 * @param {string} path - Where it is served
 * @param {Pick<Operation, 'id' | 'summary' | 'description'>} rest - Its id,
 * summary and description
 * @returns {Operation} The operation
 */
const metadata = (path, rest) => ({
  method: 'GET',
  path,
  tag: 'OAuth',
  roles: PUBLIC,
  ...rest,
});

/**
 * A CORS preflight, which browser-based clients send first.
 *
 * @param {string} path - The endpoint it is for
 * @returns {Operation} The operation
 */
const preflight = path =>
  hidden('OPTIONS', path, 'CORS preflight for browser-based clients', PUBLIC);

/** @type {Operation[]} */
const MCP_SERVER = [
  {
    method: 'POST',
    path: '/mcp',
    id: 'callMcp',
    tag: 'MCP',
    summary: 'Send a message to the MCP server',
    description:
      "Streamable HTTP: each POST carries one JSON-RPC message. Most calls are stateless and get their answer as JSON from any node. An `initialize` from a personal, `operator` or `admin` client that can answer a form elicitation opens a session on the node it reached instead: its id comes back in `Mcp-Session-Id`, its answers stream as server-sent events so a destructive step can be confirmed on the call's own stream, and `DELETE /mcp` with the id ends it. A POST that carries only notifications or responses, such as the `notifications/initialized` every client sends, gets a 202 with no body. The tools a caller sees depend on its permissions and projects. The MCP guide lists them. Without a token, the 401's `WWW-Authenticate` header names the OAuth protected resource metadata.",
    roles: MCP,
    projects: 'scoped',
    headers: [
      {
        name: 'Mcp-Session-Id',
        description:
          'The session an earlier `initialize` opened. Only its owner may name it; anyone else, and a node that does not hold it, gets a 404, and the client starts a new one.',
      },
    ],
    body: JSONRPCMessageSchema,
    status: [200, 202],
    empty: [202],
    produces: ['json', 'sse'],
  },
  {
    method: 'GET',
    path: `${V1}/mcp/clients`,
    id: 'listMcpClients',
    tag: 'MCP',
    summary: 'List the MCP clients signed in with OAuth',
    description: `With their redirect URIs and the permissions or older roles their sign-ins were granted. At most ${MAX_CLIENTS} are kept; a client that registered but never got a token is forgotten a day later.`,
    roles: ADMIN,
  },
  {
    method: 'DELETE',
    path: `${V1}/mcp/clients/:id`,
    id: 'removeMcpClient',
    tag: 'MCP',
    summary: 'Remove an MCP client',
    description:
      'Revokes every access and refresh token it holds, so it signs in again.',
    roles: ADMIN,
    params: idParams,
    status: 204,
  },
  hidden('GET', '/mcp', 'Answers 405: there is no stream to open', PUBLIC),
  hidden(
    'DELETE',
    '/mcp',
    'Ends the session Mcp-Session-Id names; 405 without one',
    MCP
  ),
];

/** @type {Operation[]} */
const OAUTH = [
  metadata(`${PATHS.protectedResource}${PATHS.resource}`, {
    id: 'getMcpResourceMetadata',
    summary: 'Read the protected resource metadata of /mcp',
    description:
      'RFC 9728: the resource tokens are issued for, the authorization server and the scopes, which are the roles `observer`, `operator` and `admin`.',
  }),
  metadata(PATHS.protectedResource, {
    id: 'getResourceMetadata',
    summary: 'Read the protected resource metadata at the root',
    description:
      'The same document, for clients that look for it without the resource path.',
  }),
  metadata(PATHS.authorizationServer, {
    id: 'getAuthorizationServerMetadata',
    summary: 'Read the authorization server metadata',
    description:
      'RFC 8414: the endpoints below, the code flow with PKCE (S256) only, and the ways a client may authenticate. The issuer is the origin of `instance.publicUrl`, else the first of `dashboard.origins`, else the origin the request came to.',
  }),
  {
    method: 'POST',
    path: PATHS.register,
    id: 'registerMcpClient',
    tag: 'OAuth',
    summary: 'Register an MCP client',
    description: `Dynamic client registration (RFC 7591), ${REGISTER_RATE_LIMIT.max} a minute per address. A redirect URI is \`https:\`, loopback \`http:\` or a native app's own scheme. A confidential client gets a \`client_secret\`, shown once. Past ${MAX_CLIENTS} clients, a registration forgets the oldest that never got a token, and is refused when every one has.`,
    roles: PUBLIC,
    body: metadataSchema,
    status: 201,
    oauthErrors: true,
  },
  {
    method: 'GET',
    path: PATHS.authorize,
    id: 'authorizeMcpClient',
    tag: 'OAuth',
    summary: 'Show the consent page',
    description:
      'Where a client sends the browser: with a passkey session, the page where a person chooses permissions and approves; when its passkey was used longer ago than the confirmation window (10 minutes, unless an owner set `dashboard.confirmationMinutes`), a page that asks to use it first; without a session, a page that asks to sign in to the dashboard first. A request it cannot answer (no PKCE, another response type or resource) gets a 400 page, never a redirect to the client. The answer goes back to the client with a code, which only it can redeem.',
    roles: PUBLIC,
    query: authorizeQuery,
    status: [200, 400],
    produces: 'html',
  },
  {
    method: 'POST',
    path: PATHS.authorize,
    id: 'answerConsent',
    tag: 'OAuth',
    summary: "The consent page's answer, from the passkey session that saw it",
    roles: ADMIN,
    body: consentForm,
    form: true,
    hidden: true,
  },
  {
    method: 'POST',
    path: PATHS.token,
    id: 'requestOAuthToken',
    tag: 'OAuth',
    summary: 'Redeem a code or a refresh token',
    description: `An access token lasts an hour and works on \`/mcp\` only; a refresh token lasts 30 days and is replaced each time it is used. A code or refresh token presented again after it was used revokes every token of that sign-in. ${CLIENT_AUTH}`,
    roles: PUBLIC,
    body: tokenForm,
    form: true,
    oauthErrors: true,
  },
  {
    method: 'POST',
    path: PATHS.revoke,
    id: 'revokeOAuthToken',
    tag: 'OAuth',
    summary: 'Revoke an access or refresh token',
    description: `RFC 7009: a token the client does not hold, or one already gone, answers 200 as well. ${CLIENT_AUTH}`,
    roles: PUBLIC,
    body: revokeForm,
    form: true,
    oauthErrors: true,
  },
  preflight(PATHS.register),
  preflight(PATHS.token),
  preflight(PATHS.revoke),
];

/** @type {Operation[]} */
export const MCP_OPERATIONS = [...MCP_SERVER, ...OAUTH];
