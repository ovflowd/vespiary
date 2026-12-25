import { READ_ROLES } from '#api/constants.mjs';

/** @import { Role } from '#api/types.d.ts' */
/** @import { Access } from '../types.d.ts' */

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
