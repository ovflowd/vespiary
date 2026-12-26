import { folderCheck } from '#cluster/files/doctor.mjs';
import { forbidden } from '#core/errors.mjs';
import { currentUserName } from '#core/process.mjs';
import { foreignNow } from '#executor/home-writes.mjs';

import { requireAdmin } from '../auth/guard.mjs';
import { mountRoutes } from '../mount-routes.mjs';

/** @import { FastifyInstance, FastifyRequest } from 'fastify' */
/** @import { VespiaryError } from '#core/errors.mjs' */
/** @import { RouteContext, RouteSpec } from '../types.d.ts' */

/**
 * What this node's daemon runs with: its user and PATH, and what its config
 * resolved to once its environment applied, such as the agent user a unit
 * sets in `VESPIARY_AGENT_USER`. `vespiary doctor` checks with these instead
 * of its own shell's, which a unit's environment never reaches. Only over the
 * unix socket: only a CLI on this machine has a use for them, and they name
 * paths and users no remote admin needs. `foreignEntries` are the entries of
 * another user that the start found and that are still there.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<Record<string, unknown>>} The daemon's environment
 * @throws {VespiaryError} `E_FORBIDDEN` over TCP
 */
const getEnvironment = async (ctx, request) => {
  if (!request.isSocket) {
    throw forbidden('only over the unix socket, from this machine');
  }

  const { config } = ctx;
  const env = ctx.env ?? process.env;

  let folders;
  if (['win32', 'darwin'].includes(process.platform)) {
    folders = await Promise.all(
      config.files.roots.map(root => folderCheck(root, process.platform, true))
    );
  }
  const foreignEntries = await foreignNow(ctx);

  return {
    ...(folders ? { folders } : {}),
    foreignEntries,
    nodeId: ctx.nodeId,
    user: currentUserName(),
    platform: process.platform,
    path: env.PATH ?? null,
    home: config.home,
    configFile: config.configFile,
    masterKeyFile: 'file' in config.masterKey ? config.masterKey.file : null,
    executor: {
      agentUser: config.executor.agentUser,
      agentSocket: config.executor.agentSocket,
    },
    cluster: {
      mode: config.cluster.mode,
      capacity: config.cluster.capacity,
      labels: config.cluster.labels,
    },
  };
};

/** @type {RouteSpec[]} */
const ROUTES = [
  {
    method: 'GET',
    url: '/environment',
    preHandler: requireAdmin(),
    handler: getEnvironment,
  },
];

/**
 * What the daemon runs with, for the local CLI.
 *
 * @param {FastifyInstance} app - The /api/v1 scope
 * @param {RouteContext} ctx - The route context
 * @returns {Promise<void>}
 */
export const registerEnvironmentRoutes = async (app, ctx) => {
  mountRoutes(app, ctx, ROUTES);
};
