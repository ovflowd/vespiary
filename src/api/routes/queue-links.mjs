import { forbidden } from '#core/errors.mjs';

import { actorOf } from '../auth/caller.mjs';
import { readScope } from '../auth/scope/visibility.mjs';

/** @import { FastifyRequest } from 'fastify' */
/** @import { Actor } from '#services/types.d.ts' */
/** @import { Auth, RouteContext } from '../types.d.ts' */

/**
 * Orchestrators attach issues only through MCP, where the chat sender is verified.
 * @param {Pick<Auth, 'role'>} auth - The caller
 * @param {{links?: unknown}} body - The enqueue body
 */
const assertNoOrchestratorLinks = (auth, body) => {
  const { links } = body;
  if (
    auth.role === 'orchestrator' &&
    links &&
    typeof links === 'object' &&
    'issues' in links &&
    Array.isArray(links.issues) &&
    links.issues.length
  ) {
    throw forbidden(
      'Issue links from the orchestrator require a verified request through MCP'
    );
  }
};

/**
 * What a copy of a job may do with the original's issue links.
 * @param {Pick<Auth, 'role'>} auth - The caller
 * @param {Actor} actor - Who queues the copy
 * @returns {Actor} The actor with link authority
 */
export const rerunActor = (auth, actor) => ({
  ...actor,
  referenceScope: auth.role === 'orchestrator' ? [] : undefined,
  authorizeIssueDelivery: auth.role === 'admin',
});

/**
 * Who queues a job over the API, and which projects its issue links may reach.
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {Auth} auth - The caller
 * @param {{links?: unknown}} body - The enqueue body
 * @returns {Promise<Actor>} The actor with link authority
 */
export const enqueueActor = async (ctx, request, auth, body) => {
  assertNoOrchestratorLinks(auth, body);
  const referenceScope = await readScope(ctx.services, auth);
  const actor = auth.personId
    ? { by: `person:${auth.personId}` }
    : actorOf(request);
  return {
    ...actor,
    referenceScope,
    authorizeIssueDelivery: auth.role === 'admin',
  };
};
