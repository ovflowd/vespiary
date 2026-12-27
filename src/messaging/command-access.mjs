import { can } from '#access/index.mjs';
import { may } from '#services/permissions.mjs';
import { readableProjects } from '#services/read-scope.mjs';

/** @import { CommandContext, CommandSpec } from './types.d.ts' */

/**
 * Resolve projects for a chat command, capturing all current ids when an
 * aggregate answer needs its scope stored for history.
 * @param {CommandContext} ctx - Services and the reader
 * @param {boolean} [captureAll] - Resolve an unrestricted scope to ids
 * @returns {Promise<string[] | null>} The projects to query
 */
export const jobProjectScope = async (
  { services, person },
  captureAll = false
) => {
  const ids = await readableProjects(services.projects, person);
  if (ids !== null || !captureAll) {
    return ids;
  }
  const projects = await services.projects.list();
  return projects.map(project => project.id);
};

/**
 * Whether a person may change jobs: their own queue work, or running the
 * project's.
 *
 * @param {CommandContext['person']} person - The person
 * @param {{ project?: { id: string, name: string } }} [where] - In which
 * project; anywhere without one
 * @returns {boolean} True when they may
 */
export const mayChangeJobs = (person, where) =>
  may(person, 'queue', where) || may(person, 'operate', where);

/**
 * What the answer to a queue command asks of whoever reads it. `operate`
 * stands for `queue` or `operate`, so that whoever only queues is asked what
 * they always were.
 *
 * @param {CommandContext['person']} person - Who ran it
 * @returns {'queue' | 'operate'} The mark of the answer
 */
export const queueReplyNeeds = person =>
  may(person, 'operate') ? 'operate' : 'queue';

/**
 * The projects whose queue a person may change, by id.
 * @param {CommandContext} ctx - Services and the person
 * @returns {Promise<string[]>} The projects
 */
export const queueProjectScope = async ({ services, person }) => {
  const projects = await services.projects.list();

  return projects
    .filter(project => mayChangeJobs(person, { project }))
    .map(project => project.id);
};

/**
 * Tells whether a person may run a command: by its permission when it names
 * one, else by its roles. A command that only shows jobs is for whoever may
 * see them, by any group of theirs.
 *
 * @param {CommandContext['person']} person - The person
 * @param {CommandSpec} spec - The command
 * @returns {boolean} True when they may
 */
export const mayRun = (person, spec) => {
  if (spec.replyPermission) {
    return can(person, spec.replyPermission);
  }

  if (spec.permission === 'queue') {
    return mayChangeJobs(person);
  }

  return spec.permission
    ? may(person, spec.permission)
    : (spec.roles ?? []).some(role =>
        person.roles.includes(/** @type {any} */ (role))
      );
};
