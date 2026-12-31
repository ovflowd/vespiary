import { forbidden } from '#core/errors.mjs';
import { assertNoUnauthorizedAsk } from '#mcp/tools/request-checks.mjs';

import { actorOf } from '../auth/caller.mjs';
import { isPersonToken } from '../auth/rights.mjs';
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
 * Holds the orchestrator to what `queue_enqueue` allows it, or work somebody
 * may not ask for would get in this way.
 * @param {Pick<RouteContext, 'services'>} ctx - The route context
 * @param {Pick<Auth, 'role'>} auth - The caller
 * @param {unknown} project - Where the job is for
 * @returns {Promise<void>}
 */
export const assertAsMcp = async ({ services }, auth, project) => {
  if (auth.role === 'orchestrator' && typeof project === 'string') {
    await assertNoUnauthorizedAsk({ services }, project);
  }
};

/**
 * Who a job is by. One that a person's token queues is that person's.
 * @param {Auth} auth - The caller
 * @param {Actor} actor - The caller, as services take it
 * @returns {Actor} The actor to queue it as
 */
export const queuerOf = (auth, actor) =>
  isPersonToken(auth) ? { ...actor, by: `person:${auth.personId}` } : actor;

/**
 * Who queues a copy of a job, and what it may do with the original's issue
 * links.
 * @param {Pick<RouteContext,'services'>} ctx - The route context
 * @param {Auth} auth - The caller
 * @param {Actor} actor - Who queues the copy
 * @param {string} project - Where the job is for
 * @returns {Promise<Actor>} The actor with link authority
 */
export const rerunActor = async (ctx, auth, actor, project) => {
  await assertAsMcp(ctx, auth, project);

  return {
    ...queuerOf(auth, actor),
    referenceScope: auth.role === 'orchestrator' ? [] : undefined,
    authorizeIssueDelivery: auth.role === 'admin',
  };
};

/**
 * Who queues a job over the API, and which projects its issue links may reach.
 * @param {Pick<RouteContext,'services'>} ctx - The route context
 * @param {Pick<FastifyRequest,'auth'>} request - The request
 * @param {Auth} auth - The caller
 * @param {{links?: unknown, project?: unknown}} body - The enqueue body
 * @returns {Promise<Actor>} The actor with link authority
 */
export const enqueueActor = async (ctx, request, auth, body) => {
  assertNoOrchestratorLinks(auth, body);
  await assertAsMcp(ctx, auth, body.project);
  const referenceScope = await readScope(ctx.services, auth);
  const actor = auth.personId
    ? { by: `person:${auth.personId}`, tokenId: auth.tokenId }
    : actorOf(request);
  return {
    ...actor,
    referenceScope,
    authorizeIssueDelivery: auth.role === 'admin',
  };
};
