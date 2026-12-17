import { forbidden, hasErrorCode } from '#core/errors.mjs';
import { may } from '#services/permissions.mjs';

/** @import { ToolCall } from '../types.d.ts' */

/**
 * Refuses a job for a chat request whose sender may not request jobs in the
 * project, so a person who may only ask questions cannot get work queued
 * through the orchestrator, whatever the message says.
 *
 * @param {ToolCall} call - The caller and the services
 * @param {string} requestId - The request the job does
 * @param {string} project - The project, by name or id
 * @returns {Promise<void>}
 */
export const assertMayRequest = async (call, requestId, project) => {
  const request = await call.services.requests.get(requestId);

  if (!request.personId) {
    return;
  }

  try {
    await call.services.people.authorize(request.personId, 'request', {
      project,
    });
  } catch (error) {
    if (hasErrorCode(error, 'E_NOT_FOUND')) {
      throw forbidden(
        `the sender of ${requestId} is no longer a known person: no job is queued for them`
      );
    }

    throw error;
  }
};

/**
 * Refuses a job the orchestrator files as its own while chat requests from
 * people who may not request jobs in the project are open. Leaving out
 * request_id must not be a way around the sender's permissions: a message
 * from someone who may only ask could otherwise talk the orchestrator into
 * queueing the work as if nobody had asked.
 *
 * @param {ToolCall} call - The caller and the services
 * @param {string} project - The project, by name or id
 * @returns {Promise<void>}
 */
export const assertNoUnauthorizedAsk = async (call, project) => {
  const open = await call.services.requests.listOpen();
  const fromPeople = open.filter(request => request.personId);

  if (fromPeople.length === 0) {
    return;
  }

  const target = await call.services.projects.get(project);
  const people = await call.services.people.list();
  const byId = new Map(people.map(person => [person.id, person]));
  const blocked = fromPeople.filter(request => {
    const person = byId.get(/** @type {string} */ (request.personId));

    return (
      !person ||
      !may(person, 'request', {
        project: { id: target.id, name: target.name },
      })
    );
  });

  if (blocked.length > 0) {
    const ids = blocked.map(request => request.id).join(', ');

    throw forbidden(
      `open chat requests from people who may not request jobs in ${target.name} are waiting (${ids}): ` +
        'pass the request_id of the request this job does, or answer and close those requests before queueing ' +
        'work of your own there'
    );
  }
};
