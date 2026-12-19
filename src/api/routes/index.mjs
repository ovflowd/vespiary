import { registerAccountRoutes } from './accounts.mjs';
import { registerApprovalRoutes } from './approvals.mjs';
import { registerAuditRoutes } from './audit.mjs';
import { registerBackupRoutes } from './backup.mjs';
import { registerBoardRoutes } from './board.mjs';
import { registerCatalogRoutes } from './catalog.mjs';
import { registerEnvironmentRoutes } from './environment.mjs';
import { registerEventRoutes } from './events.mjs';
import { registerJobRoutes } from './jobs.mjs';
import { registerLogRoutes } from './logs.mjs';
import { registerNodeRoutes } from './nodes.mjs';
import { registerPeopleRoutes } from './people.mjs';
import { registerProjectRoutes } from './projects.mjs';
import { registerQueueRoutes } from './queue.mjs';
import { registerRequestRoutes } from './requests.mjs';
import { registerSecretRoutes } from './secrets.mjs';
import { registerSettingsRoutes } from './settings.mjs';
import { registerStatusRoutes } from './status.mjs';
import { registerTokenRoutes } from './tokens.mjs';
import { registerUsageRoutes } from './usage.mjs';

/** @import { FastifyInstance } from 'fastify' */
/** @import { RouteContext } from '../types.d.ts' */

const REGISTRARS = [
  registerStatusRoutes,
  registerEventRoutes,
  registerSettingsRoutes,
  registerSecretRoutes,
  registerCatalogRoutes,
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
  registerEnvironmentRoutes,
  registerTokenRoutes,
  registerAuditRoutes,
  registerLogRoutes,
  registerBackupRoutes,
];

/**
 * Core REST routes (§11), registered under /api/v1.
 *
 * @param {FastifyInstance} app - The /api/v1 scope
 * @param {RouteContext} ctx - The module context plus the open SSE streams
 * @returns {Promise<void>}
 */
export const registerCoreRoutes = async (app, ctx) => {
  for (const register of REGISTRARS) {
    await register(app, ctx);
  }
};
