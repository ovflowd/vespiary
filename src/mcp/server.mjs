import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

import { MCP_ROLES, READ_ROLES } from '#api/constants.mjs';
import { forbidden, isVespiaryError, unauthenticated } from '#core/errors.mjs';
import { VERSION } from '#core/version.mjs';

import {
  INSTRUCTIONS,
  JSONRPC_INTERNAL_ERROR,
  JSONRPC_SERVER_ERROR,
  RESOURCES,
} from './constants.mjs';
import { claimTools } from './tools/claims.mjs';
import { integrationTools } from './tools/integrations.mjs';
import { jobTools } from './tools/jobs.mjs';
import { nodeFileTools } from './tools/node-files.mjs';
import { peopleTools } from './tools/people.mjs';
import { queueTools } from './tools/queue.mjs';
import { requestTools } from './tools/requests.mjs';
import { runnerTools } from './tools/runners.mjs';
import { canUse, jobSummary } from './tools/shared.mjs';
import { statusTools } from './tools/status.mjs';

/** @import { CallToolResult } from '@modelcontextprotocol/sdk/types.js' */
/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import { Auth, Role } from '#api/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { ToolCall, ToolDefinition } from './types.d.ts' */

/** @type {readonly ToolDefinition[]} */
export const TOOLS = Object.freeze([
  ...statusTools,
  ...requestTools,
  ...claimTools,
  ...queueTools,
  ...jobTools,
  ...peopleTools,
  ...integrationTools,
  ...runnerTools,
  ...nodeFileTools,
]);

/**
 * The tools a role may use.
 *
 * @param {Role} role - The caller's role
 * @returns {ToolDefinition[]} The tools
 */
export const toolsFor = role => TOOLS.filter(tool => canUse(tool.access, role));

/**
 * Runs a tool and turns its outcome into an MCP result: VespiaryErrors are
 * shown to the model, anything else is logged and hidden.
 *
 * @param {ToolDefinition} tool - The tool
 * @param {ToolCall} call - The caller, its context and the services
 * @param {unknown} args - The validated input
 * @returns {Promise<CallToolResult>}
 * The MCP result
 */
const runTool = async (tool, call, args) => {
  try {
    if (!canUse(tool.access, call.auth.role)) {
      throw forbidden(`role ${call.auth.role} cannot use ${tool.name}`);
    }

    const output = await tool.run(args, call);

    return {
      content: [{ type: 'text', text: output.text }],
      structuredContent: output.data,
    };
  } catch (error) {
    if (isVespiaryError(error)) {
      return {
        isError: true,
        content: [{ type: 'text', text: `${error.code}: ${error.message}` }],
      };
    }

    call.log.error({ err: error, tool: tool.name }, 'MCP tool failed');

    return {
      isError: true,
      content: [{ type: 'text', text: 'E_INTERNAL: internal error' }],
    };
  }
};

/**
 * A resource read answer with a single text body.
 *
 * @param {URL} uri - The resource URI
 * @param {string} mimeType - Its content type
 * @param {string} text - Its body
 * @returns {{ contents: { uri: string, mimeType: string, text: string }[] }}
 * The answer
 */
const resourceText = (uri, mimeType, text) => ({
  contents: [{ uri: uri.href, mimeType, text }],
});

/**
 * Registers the board, and the queue for read roles. Runner sessions get
 * neither: anyone in the claude.ai organization can start one, so they see
 * only the clipped board `runner_status` gives.
 *
 * @param {McpServer} server - The MCP server
 * @param {ModuleContext} ctx - The module context
 * @param {Role} role - The caller's role
 * @returns {void}
 */
const registerResources = (server, ctx, role) => {
  if (role === 'runner') {
    return;
  }

  server.registerResource(
    'board',
    RESOURCES.board,
    {
      title: 'Status board',
      description: "The orchestrator's published status board",
      mimeType: 'text/markdown',
    },
    async uri => {
      const board = await ctx.services.board.get();

      return resourceText(
        uri,
        'text/markdown',
        board.text || 'No status published yet.'
      );
    }
  );

  if (!(/** @type {readonly Role[]} */ (READ_ROLES).includes(role))) {
    return;
  }

  server.registerResource(
    'queue',
    RESOURCES.queue,
    {
      title: 'Queue',
      description:
        'Queued, leased, running and parked jobs in scheduling order (JSON, without prompts)',
      mimeType: 'application/json',
    },
    async uri => {
      const jobs = await ctx.services.queue.list();

      return resourceText(
        uri,
        'application/json',
        JSON.stringify({ jobs: jobs.map(jobSummary) })
      );
    }
  );
};

/**
 * A fresh MCP server holding only the tools and resources this caller's role
 * may use. Stateless Streamable HTTP needs one server per request anyway, so
 * filtering at registration keeps forbidden tools out of `tools/list` and
 * makes calling them fail as unknown.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {Auth} auth - The caller
 * @returns {McpServer} The server
 */
export const buildMcpServer = (ctx, auth) => {
  const role = /** @type {Exclude<Role, 'node'>} */ (auth.role);
  const server = new McpServer(
    { name: 'vespiary', title: 'Vespiary', version: VERSION },
    { instructions: INSTRUCTIONS[role] }
  );
  /** @type {ToolCall} */
  const call = {
    ctx,
    services: ctx.services,
    auth,
    actor: { by: auth.actor },
    log: ctx.log.child({ component: 'mcp' }),
  };

  for (const tool of toolsFor(auth.role)) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.input,
        annotations: tool.annotations,
      },
      (/** @type {any} */ args) => runTool(tool, call, args)
    );
  }

  registerResources(server, ctx, auth.role);

  return server;
};

/**
 * Answers GET and DELETE: a stateless server has no sessions to stream or
 * end.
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
        message: 'stateless server: use POST',
      },
      id: null,
    });

/**
 * Throws unless the caller may use MCP.
 *
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply, for the auth challenge
 * @returns {Auth} The caller
 */
const mcpCaller = (request, reply) => {
  const auth = request.auth;

  if (!auth) {
    reply.header('www-authenticate', 'Bearer realm="vespiary"');

    throw unauthenticated('MCP needs a bearer token');
  }

  if (!(/** @type {readonly Role[]} */ (MCP_ROLES).includes(auth.role))) {
    throw forbidden(`role ${auth.role} cannot use MCP`);
  }

  return auth;
};

/**
 * Streamable HTTP at `/mcp`, stateless with JSON responses: every POST gets
 * its own server and transport, so any node of a cluster can answer any
 * call. Authentication is the API's (bearer token, unix socket or passkey
 * session).
 *
 * @param {FastifyInstance} app - The root scope
 * @param {ModuleContext} ctx - The module context
 * @returns {Promise<void>}
 */
export const registerMcpRoutes = async (app, ctx) => {
  const log = ctx.log.child({ component: 'mcp' });

  app.post('/mcp', async (request, reply) => {
    const server = buildMcpServer(ctx, mcpCaller(request, reply));
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    reply.hijack();
    reply.raw.on('close', () => {
      void transport.close();
      void server.close();
    });

    try {
      await server.connect(transport);
      await transport.handleRequest(request.raw, reply.raw, request.body);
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
  });

  app.get('/mcp', notAllowed);
  app.delete('/mcp', notAllowed);
};
