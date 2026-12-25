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
 * Tells whether a person may run a command: by its permission when it names
 * one, else by its roles.
 *
 * @param {CommandContext['person']} person - The person
 * @param {CommandSpec} spec - The command
 * @returns {boolean} True when they may
 */
export const mayRun = (person, spec) =>
  spec.permission
    ? may(person, spec.permission)
    : (spec.roles ?? []).some(role =>
        person.roles.includes(/** @type {any} */ (role))
      );
