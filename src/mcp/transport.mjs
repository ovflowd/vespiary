import { randomUUID } from 'node:crypto';

import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

import { OAUTH_SCOPE_PREFIX } from '#api/auth/oauth/constants.mjs';
import { bearerChallenge, issuerOf } from '#api/auth/oauth/site.mjs';
import { isPersonToken } from '#api/auth/rights.mjs';
import { isProjectLimited } from '#api/auth/scope/visibility.mjs';
import { MCP_ROLES } from '#api/constants.mjs';
import {
  forbidden,
  invalid,
  notFound,
  unauthenticated,
} from '#core/errors.mjs';

import {
  JSONRPC_INTERNAL_ERROR,
  JSONRPC_SERVER_ERROR,
  ROLE_HEADER,
  SESSION_ROLES,
  STDIO_ROLES,
} from './constants.mjs';
import { buildMcpServer, clientOf } from './server.mjs';
import { callerData } from './tools/audit.mjs';

/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import { IncomingMessage, ServerResponse } from 'node:http' */
/** @import { Auth, Role } from '#api/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js' */
/** @import { McpClient, McpSession, McpSessions } from './types.d.ts' */

/** @typedef {{ ctx: ModuleContext, sessions: McpSessions, log: ModuleContext['log'] }} TransportDeps */
/** @typedef {{ auth: Auth, request: FastifyRequest, reply: FastifyReply }} Exchange */

const SESSION_HEADER = 'mcp-session-id';

/**
 * Answers GET, and DELETE without a session: there is no stream of
 * server-initiated messages to open, and nothing to end.
 *
 * @param {FastifyRequest} _request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<FastifyReply>} The 405 reply
 */
const notAllowed = async (_request, reply) =>
  reply
    .status(405)
    .header('allow', 'POST')
    .send({
      jsonrpc: '2.0',
      error: {
        code: JSONRPC_SERVER_ERROR,
        message: 'no stream here: use POST',
      },
      id: null,
    });

/**
 * The caller over the unix socket: the admin, or a lower role the local
 * stdio proxy asked for with its role header. The header can only lower it.
 *
 * @param {FastifyRequest} request - The request
 * @param {Auth} auth - The socket's admin
 * @returns {Auth} The caller
 */
const socketCaller = (request, auth) => {
  const asked = request.headers[ROLE_HEADER];

  if (asked === undefined) {
    return { ...auth, actor: 'cli:mcp' };
  }

  const role = STDIO_ROLES.find(item => item === asked);

  if (!role) {
    throw invalid(`${ROLE_HEADER} must be one of ${STDIO_ROLES.join(', ')}`);
  }

  return { ...auth, role, actor: 'cli:mcp' };
};

/**
 * Throws unless the caller may use MCP. A person who is limited to some
 * projects may not: its tools read every project. A person's token only reads
 * here, whatever its list says, as no tool names a permission yet.
 *
 * @param {FastifyRequest} request - The request
 * @returns {Auth} The caller
 */
const mcpCaller = request => {
  const { auth } = request;

  if (!auth) {
    throw unauthenticated('MCP needs a bearer token');
  }

  if (!(/** @type {readonly Role[]} */ (MCP_ROLES).includes(auth.role))) {
    throw forbidden(`role ${auth.role} cannot use MCP`);
  }

  if (isProjectLimited(auth)) {
    throw forbidden(
      `${auth.personName ?? 'this person'} is limited to some projects, and MCP reads all of them`
    );
  }

  if (isPersonToken(auth)) {
    return { ...auth, role: 'observer' };
  }

  return auth.via === 'socket' ? socketCaller(request, auth) : auth;
};

/**
 * Who a session belongs to: the OAuth client, its token, dashboard session
 * or socket role. Nobody else may use the session's id. A client's OAuth
 * access token is replaced every hour when it refreshes, so a session it
 * opened belongs to the client (`oauth:<client id>`), not to one token.
 *
 * @param {Auth} auth - The caller
 * @returns {string} The owner
 */
const ownerOf = auth => {
  if (auth.scope?.startsWith(OAUTH_SCOPE_PREFIX)) {
    return auth.scope;
  }

  if (auth.tokenId) {
    return `token:${auth.tokenId}`;
  }

  return auth.via === 'web'
    ? `web:${auth.sessionKey}`
    : `${auth.via}:${auth.role}`;
};

/**
 * Whether a POST opens a session: an `initialize` from a person's client
 * (operator or admin) that can answer a form elicitation, so destructive
 * steps can be confirmed on the call's own stream.
 *
 * @param {Auth} auth - The caller
 * @param {any} body - The JSON-RPC message
 * @returns {boolean} True when it gets a session
 */
const wantsSession = (auth, body) => {
  if (!(/** @type {readonly Role[]} */ (SESSION_ROLES).includes(auth.role))) {
    return false;
  }

  const elicitation =
    body?.method === 'initialize'
      ? body.params?.capabilities?.elicitation
      : undefined;

  return (
    typeof elicitation === 'object' &&
    elicitation !== null &&
    (Object.keys(elicitation).length === 0 || Boolean(elicitation.form))
  );
};

/**
 * The session a request names, if the caller owns it. Someone else's
 * session answers as a missing one (404): a client starts a new session on
 * a 404 (transport spec), so one whose token was replaced recovers, and
 * nobody learns which sessions exist.
 *
 * @param {TransportDeps} deps - The sessions and the clock
 * @param {string} id - The session id
 * @param {Auth} auth - The caller
 * @returns {McpSession} The session
 */
const sessionOf = ({ ctx, sessions }, id, auth) => {
  const session = sessions.get(id);

  if (
    !session ||
    session.owner !== ownerOf(auth) ||
    session.role !== auth.role
  ) {
    throw notFound(`MCP session ${id} is not on this node: start a new one`);
  }

  session.lastSeen = ctx.clock.now();

  return session;
};

/**
 * Hands a request to an MCP transport, answering 500 if it fails before
 * the transport answered.
 *
 * @param {TransportDeps} deps - The logger
 * @param {FastifyReply} reply - The hijacked reply
 * @param {() => Promise<void>} handle - Hands the request over
 * @returns {Promise<void>}
 */
const handOver = async ({ log }, reply, handle) => {
  try {
    await handle();
  } catch (error) {
    log.error({ err: error }, 'MCP request failed');

    if (!reply.raw.headersSent) {
      reply.raw.writeHead(500, { 'content-type': 'application/json' });
      reply.raw.end(
        JSON.stringify({
          jsonrpc: '2.0',
          error: { code: JSONRPC_INTERNAL_ERROR, message: 'internal error' },
          id: null,
        })
      );
    }
  }
};

/**
 * Answers one POST with its own server and transport, statelessly, with a
 * JSON response: any node of a cluster can answer any call.
 *
 * @param {TransportDeps} deps - The module context and logger
 * @param {Exchange} exchange - The caller, request and reply
 * @returns {Promise<void>}
 */
const stateless = async (deps, { auth, request, reply }) => {
  const server = buildMcpServer(
    deps.ctx,
    auth,
    clientOf({ name: request.headers['user-agent'] })
  );
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  reply.hijack();
  reply.raw.on('close', () => {
    void transport.close();
    void server.close();
  });

  await handOver(deps, reply, async () => {
    await server.connect(transport);
    await transport.handleRequest(request.raw, reply.raw, request.body);
  });
};

/**
 * The record of a session that just began.
 *
 * @param {TransportDeps} deps - The clock
 * @param {{ id: string, auth: Auth, client: McpClient | null,
 * server: McpServer, transport: StreamableHTTPServerTransport }} parts
 * - Its id, caller, client, server and transport
 * @returns {McpSession} The session
 */
const sessionRecord = ({ ctx }, { id, auth, client, server, transport }) => ({
  id,
  owner: ownerOf(auth),
  role: auth.role,
  client,
  lastSeen: ctx.clock.now(),
  /**
   * Hands a later request of the session to its transport.
   *
   * @param {IncomingMessage} req - The request
   * @param {ServerResponse} res - The response
   * @param {unknown} [body] - The parsed body
   * @returns {Promise<void>}
   */
  handle: (req, res, body) => transport.handleRequest(req, res, body),
  /**
   * Closes the transport and the server.
   *
   * @returns {Promise<void>}
   */
  async close() {
    await transport.close();
    await server.close();
  },
});

/**
 * Opens a session: its server and transport live on, in memory on this
 * node, until the client ends it or it sits idle too long. Responses stream
 * (SSE), so a tool call can ask the person at the client to confirm.
 *
 * @param {TransportDeps} deps - The module context, sessions and logger
 * @param {Exchange} exchange - The caller, request and reply
 * @returns {Promise<void>}
 */
const openSession = async (deps, { auth, request, reply }) => {
  const { ctx, sessions } = deps;
  const client = clientOf(
    /** @type {any} */ (request.body)?.params?.clientInfo
  );
  const server = buildMcpServer(ctx, auth, client);
  /** @type {StreamableHTTPServerTransport} */
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: randomUUID,
    /**
     * Keeps the session once `initialize` gave it an id.
     *
     * @param {string} id - The session id
     * @returns {void}
     */
    onsessioninitialized: id =>
      sessions.add(
        sessionRecord(deps, { id, auth, client, server, transport })
      ),
    /**
     * Forgets the session its client ended.
     *
     * @param {string} id - The session id
     * @returns {void}
     */
    onsessionclosed: id => sessions.remove(id),
  });

  await sessions.sweep(ctx.clock.now(), ownerOf(auth));
  reply.hijack();
  await handOver(deps, reply, async () => {
    await server.connect(transport);
    await transport.handleRequest(request.raw, reply.raw, request.body);
  });

  if (transport.sessionId) {
    await ctx.services.audit.record({
      actor: auth.actor,
      actorPersonId: auth.personId,
      tokenId: auth.tokenId,
      via: 'mcp',
      action: 'mcp.session',
      target: transport.sessionId,
      data: { role: auth.role, ...callerData(auth, client) },
    });
  }
};

/**
 * Routes a POST: to the session it names, to a new session, or to a
 * stateless server.
 *
 * @param {TransportDeps} deps - The module context, sessions and logger
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<void>}
 */
const post = async (deps, request, reply) => {
  const auth = mcpCaller(request);
  const id = request.headers[SESSION_HEADER];

  if (typeof id === 'string') {
    const session = sessionOf(deps, id, auth);

    reply.hijack();
    await handOver(deps, reply, () =>
      session.handle(request.raw, reply.raw, request.body)
    );

    return;
  }

  if (wantsSession(auth, request.body)) {
    await openSession(deps, { auth, request, reply });

    return;
  }

  await stateless(deps, { auth, request, reply });
};

/**
 * Ends the session a DELETE names; without one there is nothing to end.
 *
 * @param {TransportDeps} deps - The sessions and logger
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<unknown>} The 405 reply, or nothing once handed over
 */
const remove = async (deps, request, reply) => {
  const id = request.headers[SESSION_HEADER];

  if (typeof id !== 'string') {
    return notAllowed(request, reply);
  }

  const session = sessionOf(deps, id, mcpCaller(request));

  reply.hijack();
  await handOver(deps, reply, () => session.handle(request.raw, reply.raw));
};

/**
 * Adds the bearer challenge to a 401, pointing the client at the OAuth
 * metadata (RFC 9728 §5.1), also when the API's own hook refused the token.
 *
 * @param {ModuleContext} ctx - The services and listen port
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @param {unknown} payload - The body being sent
 * @returns {Promise<unknown>} The same body
 */
const challenge = async (ctx, request, reply, payload) => {
  if (reply.statusCode === 401) {
    const issuer = await issuerOf(ctx, request);

    reply.header('www-authenticate', bearerChallenge(issuer));
  }

  return payload;
};

/**
 * Streamable HTTP at `/mcp`. Most calls are stateless with JSON responses;
 * a person's client that can confirm gets a session on this node (see
 * `createSessions`). Authentication is the API's (bearer token, unix socket
 * or passkey session); a 401 points at the OAuth metadata.
 *
 * @param {FastifyInstance} app - The root scope
 * @param {ModuleContext} ctx - The module context
 * @param {McpSessions} sessions - This node's sessions
 * @returns {Promise<void>}
 */
export const registerMcpRoutes = async (app, ctx, sessions) => {
  /** @type {TransportDeps} */
  const deps = { ctx, sessions, log: ctx.log.child({ component: 'mcp' }) };

  await app.register(async scope => {
    scope.addHook('onSend', (request, reply, payload) =>
      challenge(ctx, request, reply, payload)
    );
    scope.post(
      '/mcp',
      {
        /**
         * Refuses a caller that may not use MCP.
         *
         * @param {FastifyRequest} request - The request
         * @returns {Promise<void>}
         */
        preHandler: async request => {
          mcpCaller(request);
        },
      },
      (request, reply) => post(deps, request, reply)
    );
    scope.get('/mcp', notAllowed);
    scope.delete('/mcp', (request, reply) => remove(deps, request, reply));
  });
};
