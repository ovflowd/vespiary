import { forbidden } from '#core/errors.mjs';
import { memoryInput } from '#services/memories.mjs';

import { batchAudit } from '../audit.mjs';
import { authOf } from '../auth/caller.mjs';
import { requireRole, scopedJob } from '../auth/guard.mjs';
import { readScope } from '../auth/scope/visibility.mjs';
import { READ_ROLES } from '../constants.mjs';
import { mountRoutes } from '../mount-routes.mjs';
import { validate } from '../validation.mjs';

/** @import {Auth,RouteContext} from '../types.d.ts' */
/** @import {Services} from '#services/types.d.ts' */
/** @import { FastifyInstance, FastifyRequest } from 'fastify' */

/**
 * Never accept a person id, author or agent job from command arguments.
 * @param {Services} services - Application services
 * @param {Auth & {batch?:ReturnType<typeof batchAudit>}} auth - Authenticated principal
 * @param {unknown} input - Command
 * @param {boolean} [tool] - Limit MCP writes to proposals
 * @returns {ReturnType<Services['memories']['execute']>}
 * The result shape is specific to the validated memory command.
 */
export const memoryCommand = async (services, auth, input, tool = false) => {
  const { role, tokenId, personId } = auth;
  const job = role === 'agent' ? (scopedJob(auth) ?? undefined) : undefined;
  if ((role === 'agent' && !job) || ['runner', 'node'].includes(role)) {
    throw forbidden('Memory unavailable');
  }
  let actor = auth.actor;
  if (personId) {
    actor = `person:${personId}`;
  }
  if (tokenId) {
    actor = `token:${tokenId}`;
  }
  let proposal = /** @type {"agent"|"orchestrator"|undefined} */ (undefined);
  if (tool || job) {
    proposal = 'agent';
  }
  if (role === 'orchestrator') {
    proposal = 'orchestrator';
  }
  const projects = await readScope(services, auth);
  return services.memories.execute(
    {
      projects,
      job,
      actor,
      actorPersonId: personId,
      batch: auth.batch,
      tokenId,
      via: tool ? 'mcp' : auth.via,
      admin: role === 'admin',
      person: auth.via === 'web' ? personId : null,
      proposal,
    },
    input
  );
};

/**
 * Use POST for queries too so private search terms stay out of URLs.
 * @param {FastifyInstance} app - API
 * @param {RouteContext} ctx - Services
 */
export const registerMemoryRoutes = async (app, ctx) => {
  mountRoutes(app, ctx, [
    {
      method: 'POST',
      url: '/memories',
      preHandler: requireRole(...READ_ROLES, 'agent'),
      /**
       * Dispatch the validated command.
       * @param {RouteContext} context - Services
       * @param {FastifyRequest} request - HTTP request
       * @returns {ReturnType<typeof memoryCommand>}
       * The result shape is specific to the validated memory command.
       */
      handler: (context, request) =>
        memoryCommand(
          context.services,
          { ...authOf(request), batch: batchAudit(request) },
          validate(memoryInput, request.body)
        ),
    },
  ]);
};
