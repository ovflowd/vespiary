import assert from 'node:assert/strict';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';

import { socketFetch } from '#core/socket-fetch.mjs';

/** @import { ElicitResult } from '@modelcontextprotocol/sdk/types.js' */

/**
 * @typedef {object} ConnectOptions
 * @property {(message: string) => ElicitResult | Promise<ElicitResult>}
 * [elicit] - Answers the server's confirmations; the client declares the
 * elicitation capability only with it
 * @property {string} [name] - The client's name in `clientInfo`
 * @property {string} [socket] - Connect over the daemon's unix socket, as a
 * client on the server does
 */

/**
 * `fetch` over the daemon's unix socket.
 *
 * @param {string} socket - The daemon's socket
 * @returns {(url: string | URL, init?: RequestInit) => Promise<Response>} The
 * fetch
 */
const overSocket =
  socket =>
  (url, init = {}) =>
    socketFetch(socket, new URL(url).pathname, {
      method: init.method ?? 'GET',
      headers: Object.fromEntries(new Headers(init.headers)),
      body: typeof init.body === 'string' ? init.body : undefined,
      signal: init.signal ?? undefined,
    });

/**
 * An MCP client of the daemon at `url`, with a bearer token when given.
 *
 * @param {string} url - The daemon
 * @param {string} [token] - The token
 * @param {ConnectOptions} [options] - How it answers confirmations
 * @returns {Promise<Client>} The connected client
 */
export const connect = async (url, token, options = {}) => {
  const client = new Client(
    { name: options.name ?? 'vespiary-test', version: '1.0.0' },
    { capabilities: options.elicit ? { elicitation: { form: {} } } : {} }
  );
  const elicit = options.elicit;

  if (elicit) {
    client.setRequestHandler(ElicitRequestSchema, request =>
      elicit(request.params.message)
    );
  }

  const { socket } = options;
  const transport = new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
    requestInit: token ? { headers: { authorization: `Bearer ${token}` } } : {},
    ...(socket && { fetch: overSocket(socket) }),
  });

  await client.connect(transport);

  return client;
};

/**
 * Calls a tool and flattens its answer.
 *
 * @param {Client} client - The client
 * @param {string} name - The tool
 * @param {Record<string, unknown>} [args] - Its input
 * @returns {Promise<{ text: string, data: any, isError: boolean }>} The answer
 */
export const call = async (client, name, args = {}) => {
  const response = await client.callTool({ name, arguments: args });
  const content = /** @type {{ type: string, text: string }[]} */ (
    response.content
  );

  return {
    text: content.map(part => part.text).join('\n'),
    data: response.structuredContent,
    isError: Boolean(response.isError),
  };
};

/**
 * Calls a tool that must succeed.
 *
 * @param {Client} client - The client
 * @param {string} name - The tool
 * @param {Record<string, unknown>} [args] - Its input
 * @returns {Promise<{ text: string, data: any, isError: boolean }>} The answer
 */
export const ok = async (client, name, args = {}) => {
  const response = await call(client, name, args);

  assert.equal(response.isError, false, `${name} failed: ${response.text}`);

  return response;
};

/**
 * The names of the tools a client sees, sorted.
 *
 * @param {Client} client - The client
 * @returns {Promise<string[]>} The names
 */
export const toolNames = async client => {
  const listed = await client.listTools();

  return listed.tools.map(tool => tool.name).toSorted();
};

/**
 * The text of a resource's first content.
 *
 * @param {{ contents: ({ text: string } | { blob: string })[] }} resource
 * - The resource read answer
 * @returns {string} The text, or empty
 */
export const resourceText = resource => {
  const first = resource.contents[0];

  return first && 'text' in first ? first.text : '';
};
