import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import { askerOf } from '#access/principal.mjs';
import { isPersonToken } from '#api/auth/rights.mjs';
import { callerOfTool } from '#api/auth/token-boxes.mjs';
import { forbidden, isVespiaryError } from '#core/errors.mjs';
import { VERSION } from '#core/version.mjs';

import {
  ELICIT_TIMEOUT_MS,
  INSTRUCTIONS,
  MAX_CLIENT_NAME,
} from './constants.mjs';
import { registerPrompts } from './prompts.mjs';
import { registerResources } from './resources.mjs';
import { canUse } from './tools/access.mjs';
import { approvalTools } from './tools/approvals.mjs';
import { checkTools } from './tools/checks.mjs';
import { claimTools } from './tools/claims.mjs';
import { confirmsDestructive } from './tools/confirm.mjs';
import { decisionTools } from './tools/decisions.mjs';
import { fleetTools } from './tools/fleet.mjs';
import { followupTools } from './tools/followups.mjs';
import { historyTools } from './tools/history.mjs';
import { integrationTools } from './tools/integrations.mjs';
import { issueTools } from './tools/issues.mjs';
import { jobTools } from './tools/jobs.mjs';
import { memoryTools } from './tools/memories.mjs';
import { modelTools } from './tools/models.mjs';
import { nodeFileTools } from './tools/node-files.mjs';
import { nodeTools } from './tools/nodes.mjs';
import { peopleTools } from './tools/people.mjs';
import { mayUse } from './tools/personal.mjs';
import { queueTools } from './tools/queue.mjs';
import { requestTools } from './tools/requests.mjs';
import { runnerPoolTools } from './tools/runner-pools.mjs';
import { runnerTools } from './tools/runners.mjs';
import { statusTools } from './tools/status.mjs';

/** @import { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js' */
/** @import { CallToolResult, ServerNotification, ServerRequest } from '@modelcontextprotocol/sdk/types.js' */
/** @import { Auth, Role } from '#api/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/**
 * @import {
 *   Elicit,
 *   McpClient,
 *   ToolCall,
 *   ToolDefinition,
 *   ToolView,
 * } from './types.d.ts'
 */

/**
 * The tools by subject, in the order the reference in docs/mcp.md lists
 * them.
 *
 * @type {readonly { title: string, tools: readonly ToolDefinition[] }[]}
 */
export const TOOL_GROUPS = Object.freeze([
  { title: 'Status and usage', tools: statusTools },
  { title: 'Queue', tools: queueTools },
  { title: 'Jobs', tools: [...jobTools, ...historyTools, ...followupTools] },
  { title: 'Requests', tools: requestTools },
  { title: 'Memory', tools: memoryTools },
  { title: 'Issues', tools: issueTools },
  {
    title: 'Approvals',
    tools: [...approvalTools, ...decisionTools, ...checkTools],
  },
  { title: 'People and projects', tools: peopleTools },
  { title: 'Integrations', tools: [...integrationTools, ...modelTools] },
  { title: 'Orchestrators, accounts and the fleet', tools: fleetTools },
  { title: 'Work claims', tools: claimTools },
  { title: 'Nodes', tools: nodeTools },
  { title: 'Node files', tools: nodeFileTools },
  { title: 'Runner pools', tools: runnerPoolTools },
  { title: 'Runner sessions', tools: runnerTools },
]);

/** @type {readonly ToolDefinition[]} */
export const TOOLS = Object.freeze(TOOL_GROUPS.flatMap(group => group.tools));

/**
 * The tools a role may use.
 *
 * @param {Role} role - The caller's role
 * @returns {ToolDefinition[]} The tools
 */
export const toolsFor = role => TOOLS.filter(tool => canUse(tool.access, role));

/**
 * How a tool presents itself to a caller: people's own clients
 * see how it is confirmed; Vespiary's agents see its agent view
 * when it has one, without fields that mean nothing to them.
 *
 * @param {ToolDefinition} tool - The tool
 * @param {Pick<Auth, 'role'>} auth - The caller
 * @returns {ToolView} Its description and input schema
 */
export const toolView = (tool, auth) =>
  tool.agentView && !confirmsDestructive(auth)
    ? tool.agentView
    : { description: tool.description, input: tool.input };

/**
 * Whether there is a tool of a name that a caller's server leaves out, so a
 * call of it is answered as one of no tool at all.
 *
 * @param {unknown} name - The name called
 * @param {Auth} auth - The caller
 * @returns {boolean} True for a tool the caller may not use
 */
export const isWithheld = (name, auth) =>
  TOOLS.some(tool => tool.name === name && !mayUse(tool, auth));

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
    if (!mayUse(tool, call.auth)) {
      throw forbidden(`role ${call.auth.role} cannot use ${tool.name}`);
    }

    if (!tool.annotations?.readOnlyHint) {
      call.services.tokenGuard.mark('change');
    }

    const output = await tool.run(args, call);

    return {
      content: [{ type: 'text', text: output.text }],
      structuredContent: output.data,
    };
  } catch (error) {
    if (isVespiaryError(error)) {
      // As over the API, where the answer's status says it.
      if (error.status === 401 || error.status === 403) {
        call.services.tokenGuard.mark('refused');
      }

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
 * A client-supplied value as the audit log keeps it: short, without control
 * characters.
 *
 * @param {unknown} value - The value
 * @returns {string} The value, cleaned; empty when it is not a string
 */
const cleanText = value =>
  typeof value === 'string'
    ? value
        .replaceAll(/\p{Cc}/gu, ' ')
        .trim()
        .slice(0, MAX_CLIENT_NAME)
    : '';

/**
 * A client's name and version as the audit log keeps them.
 *
 * @param {{ name?: unknown, version?: unknown } | null | undefined} info
 * - `clientInfo`, or a user agent as the name
 * @returns {McpClient | null} The client, or null without a name
 */
export const clientOf = info => {
  const name = cleanText(info?.name);
  const version = cleanText(info?.version);

  if (!name) {
    return null;
  }

  return version ? { name, version } : { name };
};

/**
 * How a tool call asks the person at the client: a form elicitation sent on
 * the call's own response stream, or null when the client cannot answer
 * one (no session, or no `elicitation` capability).
 *
 * @param {McpServer} server - The server
 * @param {RequestHandlerExtra<ServerRequest, ServerNotification>} extra - The
 * call's context
 * @returns {Elicit | null} The elicitation
 */
const elicitFor = (server, extra) => {
  if (
    !extra.sessionId ||
    !server.server.getClientCapabilities()?.elicitation?.form
  ) {
    return null;
  }

  return params =>
    server.server.elicitInput(params, {
      relatedRequestId: extra.requestId,
      signal: extra.signal,
      timeout: ELICIT_TIMEOUT_MS,
    });
};

/**
 * Counts a handler's calls while they run.
 *
 * @template {any[]} Args
 * @template Result
 * @param {() => () => void} work - Starts a count, and returns what ends it
 * @param {(...args: Args) => Promise<Result>} handler - The handler
 * @returns {(...args: Args) => Promise<Result>} The handler, counted
 */
const countedBy =
  (work, handler) =>
  async (...args) => {
    const done = work();

    try {
      const result = await handler(...args);

      return result;
    } finally {
      done();
    }
  };

/**
 * A fresh MCP server holding only the tools, resources and prompts the
 * caller's role may use: filtering at registration keeps forbidden tools out
 * of `tools/list` and makes calling them fail as unknown.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {Auth} auth - The caller
 * @param {{ client?: McpClient | null, work?: () => () => void }} [options]
 * - The client, when known before `initialize` (its user agent), and how its
 * running calls are counted
 * @returns {McpServer} The server
 */
export const buildMcpServer = (
  ctx,
  auth,
  { client = null, work = () => () => {} } = {}
) => {
  const role = /** @type {Exclude<Role, 'node'>} */ (auth.role);
  const server = new McpServer(
    { name: 'vespiary', title: 'Vespiary', version: VERSION },
    {
      instructions: auth.personRoles
        ? 'Use only the tools and projects your permissions allow. Confirm destructive calls. Only people can approve.'
        : INSTRUCTIONS[role],
    }
  );
  const log = ctx.log.child({ component: 'mcp' });

  for (const tool of TOOLS.filter(item => mayUse(item, auth))) {
    const view = toolView(tool, auth);
    // A narrowed token has each tool's own permissions in it.
    const caller = callerOfTool(auth, tool.name) ?? auth;

    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: view.description,
        inputSchema: view.input,
        annotations: tool.annotations,
      },
      countedBy(work, (/** @type {any} */ args, /** @type {any} */ extra) =>
        runTool(
          tool,
          {
            ctx,
            services: ctx.services,
            auth: caller,
            actor: {
              // As over the API, a job's creator is the person.
              by: isPersonToken(auth) ? `person:${auth.personId}` : auth.actor,
              principal: askerOf(auth),
              tokenId: auth.tokenId,
            },
            log,
            client: clientOf(server.server.getClientVersion()) ?? client,
            elicit: elicitFor(server, extra),
          },
          args
        )
      )
    );
  }

  registerResources(server, ctx, auth, handler => countedBy(work, handler));
  registerPrompts(server, auth);

  return server;
};
