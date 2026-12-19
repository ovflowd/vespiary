import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';

import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

import { socketFetch } from '#core/socket-fetch.mjs';
import { VERSION } from '#core/version.mjs';

import {
  DRAIN_TIMEOUT_MS,
  JSONRPC_SERVER_ERROR,
  ROLE_HEADER,
} from './constants.mjs';

/** @import { Readable, Writable } from 'node:stream' */
/** @import { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js' */
/** @import { Target } from '#cli/types.d.ts' */

/**
 * @typedef {object} StdioOptions
 * @property {Target} target - The daemon: its unix socket, or a URL and token
 * @property {string | null} role - The role to act as over the socket, when
 * lower than admin
 * @property {Readable} stdin - Where the client's messages come from
 * @property {Writable} stdout - Where the daemon's answers go
 * @property {(text: string) => void} warn - Where to report problems (stderr)
 */

/**
 * @typedef {object} Proxy
 * @property {StdioOptions} options - What the proxy was started with
 * @property {StdioServerTransport} local - The client's side
 * @property {StreamableHTTPClientTransport | null} upstream - The daemon's
 * @property {JSONRPCMessage | null} initialize - The client's `initialize`,
 * replayed when the daemon lost the session
 * @property {string} userAgent - What the proxy tells the daemon it is
 * @property {string} protocolVersion - What `initialize` agreed on
 * @property {Set<string | number>} waiting - Requests not answered yet
 * @property {EventEmitter} events - Says `answered` when none is waiting
 */

/**
 * `fetch` to the daemon: over its unix socket, or over HTTP(S) with the
 * token. Adds the proxy's own headers to every request.
 *
 * @param {Proxy} proxy - The proxy
 * @returns {(url: string | URL, init?: RequestInit) => Promise<Response>}
 * The fetch
 */
const fetchFor = proxy =>
  async function daemonFetch(url, init = {}) {
    const { target, role } = proxy.options;
    /** @type {Record<string, string>} */
    const headers = {
      ...Object.fromEntries(new Headers(init.headers)),
      'user-agent': proxy.userAgent,
    };
    const parsed = new URL(url);

    if (target.kind === 'socket') {
      if (role) {
        headers[ROLE_HEADER] = role;
      }

      return socketFetch(target.socket, `${parsed.pathname}${parsed.search}`, {
        method: init.method ?? 'GET',
        headers,
        body: typeof init.body === 'string' ? init.body : undefined,
        signal: init.signal ?? undefined,
      });
    }

    if (target.token) {
      headers.authorization = `Bearer ${target.token}`;
    }

    return fetch(parsed, { ...init, headers, redirect: 'error' });
  };

/**
 * The URL the proxy posts to. Over the socket the host is a placeholder.
 *
 * @param {Target} target - The daemon
 * @returns {URL} The `/mcp` URL
 */
const mcpUrl = target =>
  new URL(
    target.kind === 'socket' ? 'http://localhost/mcp' : `${target.url}/mcp`
  );

/**
 * Notes that a request got its answer.
 *
 * @param {Proxy} proxy - The proxy
 * @param {JSONRPCMessage} message - A message to the client
 * @returns {void}
 */
const answered = (proxy, message) => {
  const any = /** @type {any} */ (message);

  if (any.id !== undefined && !('method' in any)) {
    proxy.waiting.delete(any.id);

    if (proxy.waiting.size === 0) {
      proxy.events.emit('answered');
    }
  }
};

/**
 * Passes a daemon message to the client, noting the protocol version
 * `initialize` agreed on, which later requests must carry.
 *
 * @param {Proxy} proxy - The proxy
 * @param {JSONRPCMessage} message - The daemon's message
 * @returns {void}
 */
const fromDaemon = (proxy, message) => {
  const version = /** @type {any} */ (message).result?.protocolVersion;

  if (typeof version === 'string') {
    proxy.protocolVersion = version;
    proxy.upstream?.setProtocolVersion(version);
  }

  void proxy.local.send(message);
  answered(proxy, message);
};

/**
 * Reports a connection error on stderr.
 *
 * @param {Proxy} proxy - The proxy
 * @param {Error} error - The error
 * @returns {void}
 */
const reportError = (proxy, error) => {
  proxy.options.warn(`vespiary mcp: ${error.message}`);
};

/**
 * Drops a message: the answer to a replayed `initialize`.
 *
 * @returns {void}
 */
const ignore = () => {};

/**
 * Opens the connection to the daemon.
 *
 * @param {Proxy} proxy - The proxy
 * @returns {Promise<StreamableHTTPClientTransport>} The connection
 */
const connect = async proxy => {
  const upstream = new StreamableHTTPClientTransport(
    mcpUrl(proxy.options.target),
    { fetch: fetchFor(proxy) }
  );

  Object.assign(upstream, {
    onmessage: fromDaemon.bind(null, proxy),
    onerror: reportError.bind(null, proxy),
  });
  await upstream.start();
  proxy.upstream = upstream;

  return upstream;
};

/**
 * Opens a new session after the daemon lost the old one (a restart),
 * replaying the client's `initialize` without passing its answer on.
 *
 * @param {Proxy} proxy - The proxy
 * @returns {Promise<StreamableHTTPClientTransport>} The new connection
 */
const reconnect = async proxy => {
  await proxy.upstream?.close();
  const upstream = await connect(proxy);

  if (!proxy.initialize) {
    return upstream;
  }

  const forward = upstream.onmessage;

  Object.assign(upstream, { onmessage: ignore });
  await upstream.send(proxy.initialize);
  Object.assign(upstream, { onmessage: forward });
  upstream.setProtocolVersion(proxy.protocolVersion);
  await upstream.send({ jsonrpc: '2.0', method: 'notifications/initialized' });

  return upstream;
};

/**
 * Relays one client message, opening a new session and sending it again
 * once when the daemon answers that it lost the session (404).
 *
 * @param {Proxy} proxy - The proxy
 * @param {JSONRPCMessage} message - The client's message
 * @returns {Promise<void>}
 */
const relay = async (proxy, message) => {
  const any = /** @type {any} */ (message);
  const upstream = /** @type {StreamableHTTPClientTransport} */ (
    proxy.upstream
  );

  if (any.method === 'initialize') {
    const info = any.params?.clientInfo;

    proxy.initialize = message;

    if (typeof info?.name === 'string') {
      proxy.userAgent = `${info.name}/${info.version ?? '0'} vespiary-mcp-stdio/${VERSION}`;
    }
  }

  try {
    await upstream.send(message);
  } catch (error) {
    if (
      /** @type {any} */ (error)?.code !== 404 ||
      any.method === 'initialize'
    ) {
      throw error;
    }

    const fresh = await reconnect(proxy);

    await fresh.send(message);
  }
};

/**
 * Relays a client message; a request the daemon could not take is answered
 * with a JSON-RPC error, so the client does not wait forever.
 *
 * @param {Proxy} proxy - The proxy
 * @param {JSONRPCMessage} message - The client's message
 * @returns {Promise<void>}
 */
const fromClient = async (proxy, message) => {
  const id = /** @type {any} */ (message).id;
  const request = id !== undefined && 'method' in message;

  if (request) {
    proxy.waiting.add(id);
  }

  try {
    await relay(proxy, message);
  } catch (error) {
    const text = /** @type {Error} */ (error).message;

    proxy.options.warn(`vespiary mcp: ${text}`);

    if (request) {
      /** @type {JSONRPCMessage} */
      const failure = {
        jsonrpc: '2.0',
        id,
        error: {
          code: JSONRPC_SERVER_ERROR,
          message: `cannot reach the Vespiary daemon: ${text}`,
        },
      };

      await proxy.local.send(failure);
      answered(proxy, failure);
    }
  }
};

/**
 * Waits until every request the client sent was answered, or a while.
 *
 * @param {Proxy} proxy - The proxy
 * @returns {Promise<void>}
 */
const drain = async proxy => {
  if (proxy.waiting.size === 0) {
    return;
  }

  await once(proxy.events, 'answered', {
    signal: AbortSignal.timeout(DRAIN_TIMEOUT_MS),
  }).catch(() => {});
};

/**
 * Serves MCP over stdio for clients that only start local servers: every
 * message is relayed to the daemon's `/mcp`, over its unix socket (as admin,
 * or as `role`) or to a remote daemon with a token. Streamed answers,
 * confirmations (elicitation) included, come back the same way. If the
 * daemon forgets the session (a restart), the proxy opens a new one with
 * the client's own `initialize` and sends the message again. When stdin
 * ends, it answers what was asked before it exits.
 *
 * @param {StdioOptions} options - The daemon, role, streams and warnings
 * @returns {Promise<void>} Resolves when the client closes stdin
 */
export const serveStdio = async options => {
  // The SDK's reader needs Buffer chunks and spins on string ones; a byte
  // stream in between turns whatever stdin gives into Buffers.
  const input = options.stdin.pipe(new PassThrough());
  /** @type {Proxy} */
  const proxy = {
    options,
    local: new StdioServerTransport(input, options.stdout),
    upstream: null,
    initialize: null,
    userAgent: `vespiary-mcp-stdio/${VERSION}`,
    protocolVersion: '',
    waiting: new Set(),
    events: new EventEmitter(),
  };

  const ended = once(input, 'end');

  Object.assign(proxy.local, { onmessage: fromClient.bind(null, proxy) });
  await connect(proxy);
  await proxy.local.start();
  await ended;
  await drain(proxy);
  await proxy.local.close();
  await proxy.upstream?.close();
};
