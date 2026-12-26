import { effectivePermissions } from './permissions.mjs';

/** @import { PersonPermissions, ProjectsService } from './types.d.ts' */

/**
 * The projects a person may read about, by id: null for every project, else
 * the known projects their permissions name by id or name. Chat and the
 * dashboard both scope what they show with it, so neither tells a person of
 * the jobs, approvals or usage of projects out of their scope.
 *
 * @param {Pick<ProjectsService, 'list'>} projects - The projects
 * @param {{ roles: readonly string[], permissions?: PersonPermissions | null }}
 * person - Roles and own permissions
 * @returns {Promise<string[] | null>} The project ids, or null for all
 */
export const readableProjects = async (projects, person) => {
  const { projects: named } = effectivePermissions(person);

  if (named === null) {
    return null;
  }

  const known = await projects.list();

  return known
    .filter(
      project => named.includes(project.id) || named.includes(project.name)
    )
    .map(project => project.id);
};

/**
 * Whether a scope from `readableProjects` covers a project; something of no
 * project only a scope of every project covers.
 *
 * @param {readonly string[] | null} scope - The project ids, or null for all
 * @param {string | null | undefined} projectId - The project
 * @returns {boolean} True when the person may read about it
 */
export const seesProject = (scope, projectId) =>
  scope === null ||
  (typeof projectId === 'string' && scope.includes(projectId));

/**
 * A directory entry or mention recipient must share a readable project.
 * @param {readonly string[] | null} caller - Projects visible to the caller
 * @param {readonly string[] | null} recipient - Projects visible to the recipient
 * @param {string} [projectId] - Project of the directory query or message
 * @returns {boolean} Whether they share one
 */
export const sharesProject = (caller, recipient, projectId) => {
  if (projectId) {
    return seesProject(caller, projectId) && seesProject(recipient, projectId);
  }
  if (caller === null) {
    return recipient === null || recipient.length > 0;
  }
  return recipient === null
    ? caller.length > 0
    : caller.some(id => recipient.includes(id));
};
