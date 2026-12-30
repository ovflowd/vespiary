import { jobFor } from '#api/auth/guard.mjs';
import { readScope } from '#api/auth/scope/visibility.mjs';
import { READ_ROLES } from '#api/constants.mjs';
import { forbidden, invalid } from '#core/errors.mjs';

/** @import { Role } from '#api/types.d.ts' */
/** @import { Project } from '#services/types.d.ts' */
/** @import { Access, ToolCall } from '../types.d.ts' */

/** @type {Record<Access, readonly Role[]>} */
export const ACCESS_ROLES = Object.freeze({
  read: READ_ROLES,
  worker: [...READ_ROLES, 'agent'],
  own: [...READ_ROLES, 'agent', 'runner'],
  agent: ['admin', 'orchestrator', 'agent'],
  ask: ['admin', 'orchestrator', 'agent', 'runner', 'operator'],
  runner: ['runner'],
  orchestrator: ['admin', 'orchestrator'],
  observe: ['admin', 'operator', 'observer'],
  steer: ['admin', 'orchestrator', 'operator'],
  operate: ['admin', 'operator'],
  admin: ['admin'],
});

/**
 * Whether a role may use a tool of an access class.
 *
 * @param {Access} access - The tool's access class
 * @param {Role} role - The caller's role
 * @returns {boolean} True when allowed
 */
export const canUse = (access, role) => ACCESS_ROLES[access].includes(role);

/**
 * The project a caller asks something for. A job may only ask for its own.
 *
 * @param {ToolCall} call - Scoped caller
 * @param {string | undefined} requested - The project named, which only a job
 * may leave out
 * @returns {Promise<Project>} The project
 */
export const projectFor = async ({ services, auth }, requested) => {
  const jobId = jobFor(auth, null);
  if (jobId) {
    const job = await services.jobs.get(jobId);
    if (requested && requested !== job.projectId) {
      throw forbidden('This token cannot ask for that project');
    }
    return services.projects.get(job.projectId);
  }
  if (auth.role === 'agent') {
    throw forbidden('A job-scoped token is required');
  }
  if (!requested) {
    throw invalid('Name the project');
  }
  const project = await services.projects.get(requested);
  const visible = await readScope(services, auth);
  if (visible && !visible.includes(project.id)) {
    throw forbidden('This token cannot ask for that project');
  }
  return project;
};
