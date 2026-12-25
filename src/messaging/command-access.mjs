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
 * The projects whose queue a person may change, by id.
 * @param {CommandContext} ctx - Services and the person
 * @returns {Promise<string[]>} The projects
 */
export const queueProjectScope = async ({ services, person }) => {
  const projects = await services.projects.list();

  return projects
    .filter(project => may(person, 'queue', { project }))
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

  return spec.permission
    ? may(person, spec.permission)
    : (spec.roles ?? []).some(role =>
        person.roles.includes(/** @type {any} */ (role))
      );
};
