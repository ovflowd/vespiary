import { forbidden } from '#core/errors.mjs';
import { may } from '#services/permissions.mjs';

/** @import { HumanRequest, Person, Project } from '#services/types.d.ts' */
/** @import { ToolCall } from '../types.d.ts' */

/** How a job names the person who queued it, in `createdBy`. */
const PERSON = 'person:';

/** Who queues on the server itself, where only its owner is. */
const SERVER = new Set(['cli', 'cli:mcp']);

/**
 * @typedef {object} Origin
 * @property {string | null} [personId] - The person behind a request
 * @property {string | null} [onlyProject] - Set when a job asked and nobody
 * knows for whom it runs: its project, or null for a deleted job
 */

/** @typedef {Pick<ToolCall, 'services'>} Caller */

/**
 * Who a request comes from. A job's agent asks for whoever the job is for, or
 * their job could get work queued where they may not request any.
 *
 * @param {Caller} call - The services
 * @param {HumanRequest} request - The request
 * @returns {Promise<Origin>} The person, or the job's project
 */
const originOf = async ({ services }, { personId, jobId }) => {
  if (personId || !jobId) {
    return { personId };
  }

  const [job] = await services.jobs.list({ ids: [jobId], limit: 1 });
  const by = job?.createdBy ?? '';

  if (job?.requesterPersonId || by.startsWith(PERSON)) {
    return { personId: job?.requesterPersonId ?? by.slice(PERSON.length) };
  }

  return SERVER.has(by) ? {} : { onlyProject: job?.projectId ?? null };
};

/**
 * Why a request may not lead to a job in a project. One whose person is not
 * known is held to its job's project, but only where somebody is limited.
 *
 * @param {Origin} origin - Who it comes from
 * @param {Project} target - The project
 * @param {Person[]} people - Everybody on People
 * @returns {string | null} The reason, or null when it may
 */
const refusalOf = ({ personId, onlyProject }, target, people) => {
  const project = { id: target.id, name: target.name };

  if (personId) {
    const person = people.find(({ id }) => id === personId);

    if (!person) {
      return 'the sender is no longer a known person';
    }

    return may(person, 'request', { project })
      ? null
      : `${person.name} may not request in ${target.name}`;
  }

  const limited =
    onlyProject !== undefined &&
    onlyProject !== target.id &&
    people.some(
      person =>
        (may(person, 'request') || may(person, 'queue')) &&
        !may(person, 'request', { project })
    );

  return limited
    ? `nobody knows for whom its job runs, and not everybody may request in ${target.name}`
    : null;
};

/**
 * Refuses a job for a request whose sender may not request jobs in the
 * project, so a person who may only ask questions cannot get work queued
 * through the orchestrator, whatever the message says.
 *
 * @param {Pick<ToolCall, 'services'>} call - The services
 * @param {string} requestId - The request the job does
 * @param {string} project - The project, by name or id
 * @returns {Promise<void>}
 */
export const assertMayRequest = async (call, requestId, project) => {
  const request = await call.services.requests.get(requestId);
  const origin = await originOf(call, request);
  const target = await call.services.projects.get(project);
  const people = await call.services.people.list();
  const reason = refusalOf(origin, target, people);

  if (reason) {
    throw forbidden(`no job is queued for ${requestId}: ${reason}`);
  }
};

/**
 * Refuses a job the orchestrator files as its own while requests from
 * people who may not request jobs in the project are open. Leaving out
 * request_id must not be a way around the sender's permissions: a message
 * from someone who may only ask could otherwise talk the orchestrator into
 * queueing the work as if nobody had asked.
 *
 * @param {Caller} call - The services
 * @param {string} project - The project, by name or id
 * @returns {Promise<void>}
 */
export const assertNoUnauthorizedAsk = async (call, project) => {
  const open = await call.services.requests.listOpen();
  const asked = open.filter(request => request.personId || request.jobId);

  if (asked.length === 0) {
    return;
  }

  const target = await call.services.projects.get(project);
  const people = await call.services.people.list();
  /** @type {string[]} */
  const blocked = [];

  for (const request of asked) {
    const origin = await originOf(call, request);

    if (refusalOf(origin, target, people)) {
      blocked.push(request.id);
    }
  }

  if (blocked.length > 0) {
    throw forbidden(
      `open requests from people who may not request jobs in ${target.name} are waiting (${blocked.join(', ')}): ` +
        'queue the job with queue_enqueue and the request_id of the request it does, or answer and close those ' +
        'requests before queueing work of your own there'
    );
  }
};
