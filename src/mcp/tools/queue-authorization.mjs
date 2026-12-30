import { isPerson } from '#api/auth/rights.mjs';
import { assertSeesDm, visibleRequest } from '#api/auth/scope/visibility.mjs';
import { enqueueActor } from '#api/routes/queue-links.mjs';
import { forbidden } from '#core/errors.mjs';
import { seesProject } from '#services/read-scope.mjs';

import { issueScope, issueSender } from './issue-scope.mjs';
import {
  assertMayRequest,
  assertNoUnauthorizedAsk,
} from './request-checks.mjs';

/** @import { Actor } from '#services/types.d.ts' */
/** @import { HumanRequest } from '../../services/request-types.d.ts' */
/** @import {ToolCall} from '../types.d.ts' */

/**
 * Check request permissions and attribute personal context to the requester.
 * @param {ToolCall} call - Authenticated MCP caller
 * @param {{project:string,request_id?:string,links?:{issues:string[]}}} args - Job request
 * @returns {Promise<Actor>}
 * The queue actor and any issue scope inherited from the request.
 */
export async function authorizeEnqueue(call, args) {
  const id = args.request_id;
  if (isPerson(call.auth)) {
    if (id) {
      await visibleRequest(call.services, call.auth, id);
      await assertMayRequest(call, id, args.project);
    }
    return enqueueActor(call.ctx, call, call.auth, args);
  }
  return authorizeAgent(call, args);
}

/** Check the sender whose request the agent is acting on.
 * @param {ToolCall} call - Agent or older client
 * @param {{project:string,request_id?:string,links?:{issues:string[]}}} args - Job request
 * @returns {Promise<Actor>} The queue actor
 */
async function authorizeAgent(call, args) {
  const { project, request_id: id } = args;
  if (args.links?.issues.length) {
    const sender = await issueSender(call, id);
    if (sender) {
      await call.services.people.authorize(sender.person.id, 'request', {
        project,
      });
      const scope = await issueScope(call, sender);
      const target = await call.services.projects.get(project);
      if (!seesProject(scope, target.id)) {
        throw forbidden(
          'The request cannot attach issue links to this project'
        );
      }
      return {
        ...call.actor,
        // The caller's own token would take the person's place.
        tokenId: undefined,
        personId: sender.person.id,
        referenceScope: scope,
        issueRequestId: sender.request.id,
        authorizeIssueDelivery: false,
      };
    }
  }

  if (id) {
    await assertSeesDm(call.services, call.auth, id);
    await assertMayRequest(call, id, project);
  } else if (call.auth.role !== 'admin') {
    await assertNoUnauthorizedAsk(call, project);
  }

  const request = await enqueueRequest(call, id);
  // The job gets its requester's private notes. What a token posted must not
  // bring them, as the token could read them in the result.
  const inPerson =
    request?.personId && ['chat', 'web'].includes(request.source);
  return {
    ...call.actor,
    tokenId: inPerson ? undefined : call.actor.tokenId,
    personId: inPerson ? request.personId : undefined,
    // What a program of theirs asked for is still their work.
    askedFor: inPerson ? undefined : (request?.personId ?? undefined),
    issueRequestId: inPerson ? request.id : undefined,
    authorizeIssueDelivery: call.auth.role !== 'orchestrator',
  };
}

/**
 * Attribute ordinary jobs for orchestrators with a registered identity.
 * @param {ToolCall} call - Authenticated MCP caller
 * @param {string|undefined} id - Request ID
 * @returns {Promise<HumanRequest | null>} The attributed request, when one is available.
 */
async function enqueueRequest(call, id) {
  if (!id || call.auth.role !== 'orchestrator') {
    return null;
  }
  const trusted = await call.services.memories.assigned(call.auth.tokenId);
  if (!trusted) {
    return null;
  }
  const request = await call.services.requests.get(id);
  return request.status === 'open' ? request : null;
}
