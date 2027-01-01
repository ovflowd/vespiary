import { VespiaryError } from '#core/errors.mjs';

import { registerLiveRoute } from '../live.mjs';
import { registerAccountRoutes } from './accounts.mjs';
import { registerApprovalRoutes } from './approvals.mjs';
import { registerAuditRoutes } from './audit.mjs';
import { registerBackupRoutes } from './backup.mjs';
import { registerBoardRoutes } from './board.mjs';
import { registerCapacityRoutes } from './capacity.mjs';
import { registerCatalogRoutes } from './catalog.mjs';
import { registerCheckStepRoutes } from './check-steps.mjs';
import { registerEnvironmentRoutes } from './environment.mjs';
import { registerEventRoutes } from './events.mjs';
import { registerFollowupRoutes } from './followups.mjs';
import { registerGroupRoutes } from './groups.mjs';
import { registerJobChanges } from './job-changes.mjs';
import { registerJobComments } from './job-comments.mjs';
import { registerJobRoutes } from './jobs.mjs';
import { registerLogRoutes } from './logs.mjs';
import { registerMemberRoutes } from './members.mjs';
import { registerMemoryRoutes } from './memories.mjs';
import { registerNodeRoutes } from './nodes.mjs';
import { registerOrchestratorApprovalRoutes } from './orchestrator-approval.mjs';
import { registerPeopleRoutes } from './people.mjs';
import { registerPlannedTaskRoutes } from './planned-tasks.mjs';
import { registerProjectRoutes } from './projects.mjs';
import { registerQueueRoutes } from './queue.mjs';
import { registerReferenceRoutes } from './references.mjs';
import { registerRequestRoutes } from './requests.mjs';
import { registerSecretRoutes } from './secrets.mjs';
import { registerSettingsRoutes } from './settings.mjs';
import { registerStatusRoutes } from './status.mjs';
import { registerTaskBoardRoutes } from './task-boards.mjs';
import { registerTaskGoalRoutes } from './task-goals.mjs';
import { registerTaskLinkRoutes } from './task-links.mjs';
import { registerTaskRoutes } from './tasks.mjs';
import { registerTermsRoutes } from './terms.mjs';
import { registerTokenConversionRoutes } from './token-conversion.mjs';
import { registerTokenRoutes } from './tokens.mjs';
import { registerUsageRoutes } from './usage.mjs';

/** @import { FastifyInstance, FastifyRequest } from 'fastify' */
/** @import { RouteContext } from '../types.d.ts' */

const REGISTRARS = [
  registerStatusRoutes,
  registerCapacityRoutes,
  registerEventRoutes,
  registerLiveRoute,
  registerFollowupRoutes,
  registerSettingsRoutes,
  registerSecretRoutes,
  registerCatalogRoutes,
  registerAccountRoutes,
  registerTermsRoutes,
  registerProjectRoutes,
  registerCheckStepRoutes,
  registerOrchestratorApprovalRoutes,
  registerQueueRoutes,
  registerReferenceRoutes,
  registerJobRoutes,
  registerJobChanges,
  registerJobComments,
  registerTaskRoutes,
  registerPlannedTaskRoutes,
  registerTaskLinkRoutes,
  registerTaskBoardRoutes,
  registerTaskGoalRoutes,
  registerRequestRoutes,
  registerBoardRoutes,
  registerMemoryRoutes,
  registerApprovalRoutes,
  registerPeopleRoutes,
  registerMemberRoutes,
  registerGroupRoutes,
  registerUsageRoutes,
  registerNodeRoutes,
  registerEnvironmentRoutes,
  registerTokenRoutes,
  registerTokenConversionRoutes,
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
  const checkPage = app.createRateLimit({
    max: 20,
    timeWindow: 1000,
    allowList: [],
    /**
     * @param {FastifyRequest} request - Authenticated history request
     * @returns {string} The caller's bucket for throttling history requests.
     */
    keyGenerator: request => {
      const { auth } = request;
      return auth?.personId ?? auth?.tokenId ?? auth?.actor ?? 'anonymous';
    },
  });
  app.addHook('preHandler', async (request, reply) => {
    const path = request.routeOptions.url;
    if (
      !request.auth ||
      (path !== '/api/v1/logs' && path !== '/api/v1/events/recent')
    ) {
      return;
    }
    const limit = await checkPage(request);
    if (!limit.isAllowed && limit.isExceeded) {
      reply.header('Retry-After', limit.ttlInSeconds);
      throw new VespiaryError('E_RATE_LIMITED', 'Too many history requests');
    }
  });
  for (const register of REGISTRARS) {
    await register(app, ctx);
  }
};
