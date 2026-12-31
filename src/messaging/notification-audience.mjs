import {
  matchesRoles,
  projectResource,
  recipientsFor,
} from '#access/index.mjs';
import { hasErrorCode } from '#core/errors.mjs';
import { mayDecide } from '#services/approval-decision.mjs';
import { isDecision } from '#services/decision-input.mjs';
import { readableProjects, sharesProject } from '#services/read-scope.mjs';

/** @import { Resource } from '../access/types.d.ts' */
/** @import { Approval, Person } from '#services/types.d.ts' */
/** @import { HubDeps, OutboundMessage } from './types.d.ts' */
/** @import { AccessEvent } from '#access/index.mjs' */

/**
 * Resolve the live approval and its project before reading the people directory.
 * @param {HubDeps} deps - Current resources
 * @param {OutboundMessage} message - Stored delivery
 * @returns
 * {Promise<{ approval: Approval; projectId: string | undefined; resource: Resource; asks: ((person: Person) => boolean) | undefined; } | null>}
 * The access resource, its associated approval and project ID, and for a
 * request to answer who may still say yes to it.
 */
const approvalAccess = async ({ services, clock }, message) => {
  try {
    const approval = await services.approvals.get(
      message.approvalId ?? message.ref ?? ''
    );
    if (
      message.kind === 'approval' &&
      (approval.state !== 'pending' || approval.expiresAt <= clock.now())
    ) {
      return null;
    }
    const project = await services.approvals.projectOf(approval);
    if (approval.jobId && !project) {
      return null;
    }
    let asks;
    if (message.kind === 'approval') {
      const scope = await services.approvals.scopeOf(approval);
      /** @param {Person} person - A recipient
       * @returns {boolean} Whether they may say yes */
      asks = person => mayDecide(person, approval, scope);
    }
    return {
      approval,
      projectId: project?.id,
      resource: projectResource(project),
      asks,
    };
  } catch (error) {
    if (hasErrorCode(error, 'E_NOT_FOUND')) {
      return null;
    }
    throw error;
  }
};

/** A blocker asks only those who can answer it.
 * @param {OutboundMessage} input - Stored project delivery
 * @returns {string} What a reader of the project needs to receive it
 */
const readerPermission = ({ requestId, requiredPermission }) =>
  requestId
    ? 'request.answer'
    : (requiredPermission ?? 'notifications.receive:activity');

/**
 * @param {HubDeps} deps - Current resources
 * @param {OutboundMessage} input - Stored delivery
 * @returns {Promise<{message:OutboundMessage,event:AccessEvent|null,approval?:Approval,asks?:(person:Person)=>boolean}|null>} Scope and message
 */
const accessOf = async (deps, input) => {
  if (input.kind === 'approval' || input.approvalId) {
    const access = await approvalAccess(deps, input);
    if (!access) {
      return null;
    }
    const { approval, projectId, resource, asks } = access;
    return {
      approval,
      message: {
        ...input,
        approvalId: approval.id,
        projectId,
        // Entries queued by older leaders can still carry a group summary.
        groupText: isDecision(approval) ? undefined : input.groupText,
      },
      event: { permission: 'notifications.receive:approval', resource },
      asks,
    };
  }
  if (input.projectId) {
    const project = await deps.services.projects.find(input.projectId, {
      idOnly: true,
    });
    if (!project) {
      return null;
    }
    return {
      message: input,
      event: {
        permission: input.ownerOnly
          ? 'instance.owner'
          : readerPermission(input),
        resource: projectResource(project),
      },
    };
  }
  if (input.ownerOnly || input.recipientIds === undefined) {
    return {
      message: input,
      event: {
        permission: 'instance.owner',
        resource: { scope: 'system' },
      },
    };
  }
  return { message: input, event: null };
};

/**
 * Resolve a queued event against current identities and grants.
 * @param {HubDeps} deps - Messaging
 * @param {OutboundMessage} input - Stored event
 * @param {string} [personId] - Recheck one destination just before sending
 * @returns {Promise<{message:OutboundMessage, people:Person[], approval?:Approval}|null>} Current audience and approval, or null for an obsolete delivery
 */
export const currentAudience = async (deps, input, personId) => {
  if (input.requestId) {
    const waiting = await needsAnswer(deps, input.requestId);
    if (!waiting) {
      return null;
    }
  }
  const scoped = await accessOf(deps, input);
  if (!scoped) {
    return null;
  }
  const { event, message, approval, asks } = scoped;
  const everyone = await deps.services.people.list();
  const candidates = everyone.filter(person => {
    const roles = message.recipientRoles?.[person.id];
    return (
      (!personId || person.id === personId) &&
      (!message.recipientIds || message.recipientIds.includes(person.id)) &&
      (!roles || matchesRoles(person, roles)) &&
      (!asks || asks(person))
    );
  });
  const eligible = event
    ? recipientsFor(event, candidates)
    : candidates.flatMap(person =>
        recipientsFor(
          {
            permission: `notifications.receive:${input.kind}`,
            resource: { scope: 'person', id: person.id },
          },
          [person]
        )
      );
  if (!message.mentionSenderId) {
    return { message, people: eligible, approval };
  }
  const sender = everyone.find(person => person.id === message.mentionSenderId);
  if (!sender) {
    return { message, people: [] };
  }
  const scope = await readableProjects(deps.services.projects, sender);
  const people = [];
  for (const person of eligible) {
    const recipient = await readableProjects(deps.services.projects, person);
    if (sharesProject(scope, recipient, message.projectId)) {
      people.push(person);
    }
  }
  return { message, people };
};

/** @param {HubDeps} deps - Current resources
 * @param {string} id - Delayed question or blocker
 * @returns {Promise<boolean>} The request still needs a person
 */
const needsAnswer = async ({ services }, id) => {
  try {
    const request = await services.requests.get(id);
    return (
      request.status === 'open' &&
      request.waitingOn === 'human' &&
      !request.approvalRef
    );
  } catch (error) {
    if (hasErrorCode(error, 'E_NOT_FOUND')) {
      return false;
    }
    throw error;
  }
};
