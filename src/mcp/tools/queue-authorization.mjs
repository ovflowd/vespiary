import { forbidden } from '#core/errors.mjs';
import { seesProject } from '#services/read-scope.mjs';

import { issueScope, issueSender } from './issue-scope.mjs';
import {
  assertMayRequest,
  assertNoUnauthorizedAsk,
} from './request-checks.mjs';

/** @import { HumanRequest } from '../../services/request-types.d.ts' */
/** @import {ToolCall} from '../types.d.ts' */

/**
 * Check request permissions and attribute personal context to the requester.
 * @param {ToolCall} call - Authenticated MCP caller
 * @param {{project:string,request_id?:string,links?:{issues:string[]}}} args - Job request
 * @returns
 * {Promise<{ personId: string;
 * referenceScope: string[] | null;
 * issueRequestId: string;
 * authorizeIssueDelivery: boolean;
 * by: string;
 * principal?: string;
 * } | { personId: string | null | undefined;
 * issueRequestId: string | undefined;
 * authorizeIssueDelivery: boolean;
 * by: string;
 * principal?: string;
 * }>}
 * The queue actor and any issue scope inherited from the request.
 */
export async function authorizeEnqueue(call, args) {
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
        personId: sender.person.id,
        referenceScope: scope,
        issueRequestId: sender.request.id,
        authorizeIssueDelivery: false,
      };
    }
  }

  if (id) {
    await assertMayRequest(call, id, project);
  } else if (call.auth.role !== 'admin') {
    await assertNoUnauthorizedAsk(call, project);
  }

  const request = await enqueueRequest(call, id);
  return {
    ...call.actor,
    personId: request?.personId,
    issueRequestId:
      request?.personId && ['chat', 'web'].includes(request.source)
        ? request.id
        : undefined,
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
