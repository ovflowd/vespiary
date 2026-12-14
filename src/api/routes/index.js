import { registerAccountRoutes } from "./accounts.js";
import { registerApprovalRoutes } from "./approvals.js";
import { registerAuditRoutes } from "./audit.js";
import { registerBoardRoutes } from "./board.js";
import { registerEventRoutes } from "./events.js";
import { registerJobRoutes } from "./jobs.js";
import { registerNodeRoutes } from "./nodes.js";
import { registerPeopleRoutes } from "./people.js";
import { registerProjectRoutes } from "./projects.js";
import { registerQueueRoutes } from "./queue.js";
import { registerRequestRoutes } from "./requests.js";
import { registerSecretRoutes } from "./secrets.js";
import { registerSettingsRoutes } from "./settings.js";
import { registerStatusRoutes } from "./status.js";
import { registerTokenRoutes } from "./tokens.js";
import { registerUsageRoutes } from "./usage.js";

/** @import { FastifyInstance } from 'fastify' */
/** @import { ModuleContext } from '../../modules.js' */
/** @import { SseStream } from '../sse.js' */

/** @typedef {ModuleContext & { streams: Set<SseStream> }} RouteContext */

/**
 * Core REST routes (§11), registered under /api/v1.
 * @param {FastifyInstance} app
 * @param {RouteContext} ctx
 */
export async function registerCoreRoutes(app, ctx) {
  for (const register of [
    registerStatusRoutes,
    registerEventRoutes,
    registerSettingsRoutes,
    registerSecretRoutes,
    registerAccountRoutes,
    registerProjectRoutes,
    registerQueueRoutes,
    registerJobRoutes,
    registerRequestRoutes,
    registerBoardRoutes,
    registerApprovalRoutes,
    registerPeopleRoutes,
    registerUsageRoutes,
    registerNodeRoutes,
    registerTokenRoutes,
    registerAuditRoutes,
  ]) {
    await register(app, ctx);
  }
}
