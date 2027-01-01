import {
  isProjectLimited,
  readScope,
  withVisibleParents,
} from '#api/auth/scope/visibility.mjs';
import { callerOfTool } from '#api/auth/token-boxes.mjs';
import { READ_ROLES } from '#api/constants.mjs';
import { clusterView } from '#cluster/health.mjs';

import { RESOURCES } from './constants.mjs';
import { jobSummary, projectNames } from './tools/job-view.mjs';
import { liveSnapshot, renderSnapshot } from './tools/snapshot.mjs';

/** @import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js' */
/** @import { Auth, Role } from '#api/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */

/**
 * @typedef {(handler: (uri: URL) => Promise<ReturnType<typeof resourceText>>) =>
 * (uri: URL) => Promise<ReturnType<typeof resourceText>>} Counted
 */

/**
 * The roles people's own clients hold. They get the status and node
 * resources and the prompts; Vespiary's agents keep theirs as they were.
 */
export const PEOPLE_ROLES = /** @type {readonly Role[]} */ ([
  'admin',
  'operator',
  'observer',
]);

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
 * Registers the live status and the cluster's nodes, for people's clients.
 *
 * @param {McpServer} server - The MCP server
 * @param {ModuleContext} ctx - The module context
 * @param {Auth} auth - The caller
 * @param {Counted} counted - Counts the calls of a read that takes much
 * @returns {void}
 */
const registerPeopleResources = (server, ctx, auth, counted) => {
  // A narrowed token reads each resource under the switches of its tool.
  const reader = callerOfTool(auth, 'get_live_status');

  if (reader) {
    registerStatusResource(server, ctx, reader, counted);
  }

  if (!callerOfTool(auth, 'nodes_list')) {
    return;
  }

  server.registerResource(
    'nodes',
    RESOURCES.nodes,
    {
      title: 'Nodes',
      description:
        "The cluster's nodes with role, health, capabilities, capacity, running jobs and the leader (JSON)",
      mimeType: 'application/json',
    },
    async uri => {
      const view = await clusterView(ctx);

      return resourceText(uri, 'application/json', JSON.stringify(view));
    }
  );
};

/**
 * Registers the live status.
 *
 * @param {McpServer} server - The MCP server
 * @param {ModuleContext} ctx - The module context
 * @param {Auth} auth - Who reads it
 * @param {Counted} counted - Counts the calls of a read that takes much
 * @returns {void}
 */
const registerStatusResource = (server, ctx, auth, counted) => {
  server.registerResource(
    'status',
    RESOURCES.status,
    {
      title: 'Live status',
      description:
        'Orchestrator state, running jobs and their progress, the head of the queue, unacknowledged jobs, pending ' +
        'approvals, open requests, usage today and node health (what get_live_status returns)',
      mimeType: 'text/markdown',
    },
    counted(async uri => {
      const call = {
        ctx,
        services: ctx.services,
        auth,
        actor: { by: auth.actor },
        log: ctx.log,
        client: null,
        elicit: null,
      };
      const snapshot = await liveSnapshot(call);
      const names = await projectNames(ctx.services);

      return resourceText(
        uri,
        'text/markdown',
        renderSnapshot(snapshot, names)
      );
    })
  );
};

/**
 * Registers the board, the queue for read roles, and the live status and
 * nodes for people's clients. Runner sessions get none: anyone in the
 * claude.ai organization can start one, so they see only the clipped board
 * `runner_status` gives.
 *
 * @param {McpServer} server - The MCP server
 * @param {ModuleContext} ctx - The module context
 * @param {Auth} auth - The caller
 * @param {Counted} counted - Counts the calls of a read that takes much
 * @returns {void}
 */
export const registerResources = (server, ctx, auth, counted) => {
  if (auth.role === 'runner') {
    return;
  }

  if (!isProjectLimited(auth) && callerOfTool(auth, 'get_status')) {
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
  }

  if (!(/** @type {readonly Role[]} */ (READ_ROLES).includes(auth.role))) {
    return;
  }

  const queueReader = callerOfTool(auth, 'queue_list');

  if (queueReader) {
    registerQueueResource(server, ctx, queueReader, counted);
  }

  if (PEOPLE_ROLES.includes(auth.role)) {
    registerPeopleResources(server, ctx, auth, counted);
  }
};

/**
 * Registers the queue.
 *
 * @param {McpServer} server - The MCP server
 * @param {ModuleContext} ctx - The module context
 * @param {Auth} auth - Who reads it
 * @param {Counted} counted - Counts the calls of a read that takes much
 * @returns {void}
 */
const registerQueueResource = (server, ctx, auth, counted) => {
  server.registerResource(
    'queue',
    RESOURCES.queue,
    {
      title: 'Queue',
      description:
        'Queued, leased, running and parked jobs in scheduling order (JSON, without prompts)',
      mimeType: 'application/json',
    },
    counted(async uri => {
      const projectIds = await readScope(ctx.services, auth);
      const listed = await ctx.services.queue.list({ projectIds });
      const jobs = await withVisibleParents(ctx.services, auth, listed);

      return resourceText(
        uri,
        'application/json',
        JSON.stringify({ jobs: jobs.map(jobSummary) })
      );
    })
  );
};
