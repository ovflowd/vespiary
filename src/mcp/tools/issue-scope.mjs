import { readScope, visibleRequest } from '#api/auth/scope/visibility.mjs';
import { forbidden } from '#core/errors.mjs';
import { CLAIM_PREFIX } from '#orchestrator/constants.mjs';
import {
  orchestratorOfScope,
  orchestratorSpecs,
} from '#orchestrator/instances.mjs';
import { readableProjects } from '#services/read-scope.mjs';

/** @import { HumanRequest } from '../../services/request-types.d.ts' */
/** @import { Person } from '../../services/models.d.ts' */
/** @import {ToolCall} from '../types.d.ts' */

/**
 * Resolve an open request to its verified sender and assigned orchestrator.
 * @param {ToolCall} call - Authenticated caller
 * @param {string|undefined} id - Request to correlate
 * @returns
 * {Promise<{ request: HumanRequest; person: Person; } | null>}
 * The verified request and sender, or null when no sender applies.
 */
export const issueSender = async (call, id) => {
  if (call.auth.role !== 'orchestrator' && !id) {
    return null;
  }
  if (!id) {
    throw forbidden('An issue action requires a verified open request');
  }
  const { services, auth } = call;
  const request = await visibleRequest(services, auth, id);
  if (
    !request.personId ||
    request.status !== 'open' ||
    !['chat', 'web'].includes(request.source)
  ) {
    throw forbidden('An issue action requires a verified open chat request');
  }
  if (auth.role === 'orchestrator') {
    await assertAssigned(call, id);
  } else if (auth.personId !== request.personId) {
    throw forbidden('This request belongs to a different sender');
  }
  const person = await services.people.get(request.personId);
  return { request, person };
};

/**
 * Check daemon-issued orchestrator identity and request assignment.
 * @param {ToolCall} call - Authenticated caller
 * @param {string} id - Open request
 */
async function assertAssigned({ services, auth, ctx }, id) {
  const member = orchestratorOfScope(auth.scope);
  const assigned = await services.memories.assigned(auth.tokenId);
  if (!member || !assigned) {
    throw forbidden('This request is not assigned to the caller');
  }
  const claim = await services.leases.get(`${CLAIM_PREFIX}request:${id}`);
  if (claim?.holder === member && claim.expiresAt > ctx.clock.now()) {
    return;
  }
  const settings = await services.settings.get('orchestrator');
  const enabled = orchestratorSpecs(settings).filter(spec => spec.enabled);
  if (claim || enabled.length !== 1 || enabled[0]?.id !== member) {
    throw forbidden('This request is not assigned to the caller');
  }
}

/**
 * A shared agent session can retain chat from multiple people. A selected
 * request cannot expand what that session is allowed to see.
 * @param {ToolCall} call - Authenticated caller
 * @param {Awaited<ReturnType<typeof issueSender>>} sender - Verified request
 * @returns {Promise<string[] | null>} Visible project IDs, or null for unrestricted access.
 */
export const issueScope = async ({ auth, services }, sender) => {
  if (auth.role !== 'orchestrator') {
    const scope = await readScope(services, auth);
    if (!sender) {
      return scope;
    }
    const named = await readableProjects(services.projects, sender.person);
    return intersect(scope, named);
  }
  const people = await services.people.list();
  if (!sender) {
    return [];
  }
  let scope = await readableProjects(services.projects, sender.person);

  // Whoever is in no group reads nothing, and never hears this session.
  for (const person of people.filter(({ groups }) => groups.length > 0)) {
    const named = await readableProjects(services.projects, person);
    scope = intersect(scope, named);
  }
  return scope;
};

/**
 * Intersect project restrictions where null represents every project.
 * @param {string[]|null} first - First scope
 * @param {string[]|null} second - Second scope
 * @returns {string[] | null} IDs visible in both scopes, or null when both are unrestricted.
 */
const intersect = (first, second) => {
  if (first === null) {
    return second;
  }
  return second === null ? first : first.filter(id => second.includes(id));
};
