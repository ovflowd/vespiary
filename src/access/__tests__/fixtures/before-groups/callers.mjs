// The callers of the rights before groups that had logic of their own, copied
// from c754bf834 (0.3.0): the reference `before-groups.test.mjs` compares
// with. Do not change it.
import { forbidden } from '#core/errors.mjs';

import { can, matchesRoles } from './access.mjs';
import { effectivePermissions, may } from './permissions.mjs';

/** @import { Auth, Rights } from '#api/types.d.ts' */
/** @import { Person, PersonAction, PersonPermissions, ProjectsService, NotificationVisibility } from '#services/types.d.ts' */

/** @type {PersonAction[]} */
const PERSON_ACTIONS = ['ask', 'request', 'approve', 'queue'];
const TRUSTED_ROLES = ['owner', 'approver'];
const ACTION_TEXT = /** @type {const} */ ({
  ask: 'talk to the orchestrator',
  request: 'post requests',
  queue: 'change the queue',
  approve: 'decide approvals',
});

// src/api/auth/rights.mjs and scope.mjs
/**
 * What a caller may do: an admin everything; a dashboard session of anyone
 * else the actions and projects its person's roles or own permissions give,
 * as in chat; any other caller only what its role's routes allow.
 *
 * @param {Auth} auth - The caller
 * @returns {Omit<Rights, 'groups'>} Its rights
 */
export const rightsOf = auth => {
  if (auth.role === 'admin') {
    return { admin: true, actions: [...PERSON_ACTIONS], projects: null };
  }

  if (auth.via !== 'web' || !auth.personRoles) {
    return { admin: false, actions: [], projects: null };
  }

  const granted = effectivePermissions({
    roles: auth.personRoles,
    permissions: auth.personPermissions ?? null,
  });

  return { admin: false, actions: granted.actions, projects: granted.projects };
};

/**
 * Whether a caller may take a person action at all, wherever.
 *
 * @param {Auth} auth - The caller
 * @param {PersonAction} action - The action
 * @returns {boolean} True when its rights include it
 */
export const hasAction = (auth, action) =>
  rightsOf(auth).actions.includes(action);

/**
 * Throws unless a dashboard session's person may take an action in a project,
 * as their permissions limit it; anyone else passed the route's guard already.
 *
 * @param {Auth} auth - The caller
 * @param {PersonAction} action - The action
 * @param {{ id: string, name: string }} project - Where
 * @returns {void}
 */
export const assertMayIn = (auth, action, project) => {
  if (auth.via !== 'web' || auth.role === 'admin') {
    return;
  }

  const person = {
    roles: auth.personRoles ?? [],
    permissions: auth.personPermissions ?? null,
  };

  if (!may(person, action, { project })) {
    throw forbidden(
      `${auth.personName ?? 'this person'} may not ${ACTION_TEXT[action]} in ${project.name}`
    );
  }
};

/**
 * Whether a caller's reads are limited to some projects: the dashboard
 * session of a person whose permissions name projects, as chat limits theirs.
 * Everyone else reads every project.
 *
 * @param {Auth | null} auth - The caller
 * @returns {boolean} True when they are
 */
export const isProjectLimited = auth =>
  auth?.via === 'web' &&
  auth.role !== 'admin' &&
  rightsOf(auth).projects !== null;

// src/services/read-scope.mjs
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

// src/messaging/model.mjs and direct-message.mjs
/**
 * Tells whether a person may answer approvals, send files and manage the
 * queue from chat.
 *
 * @param {{ roles: readonly string[] }} person - Person with their roles
 * @returns {boolean} True for owners and approvers
 */
export const isTrusted = person =>
  person.roles.some(role =>
    /** @type {readonly string[]} */ (TRUSTED_ROLES).includes(role)
  );

/**
 * Tells whether a person may answer approvals: owners and approvers, or anyone
 * whose own permissions say so. The approvals service checks the project too.
 *
 * @param {Pick<Person, 'roles' | 'permissions'>} person - Roles and own
 * permissions
 * @returns {boolean} True when they may approve somewhere
 */
export const mayApprove = person => can(person, 'job.approve');

/** @param {Person} person - Current recipient
 * @param {NotificationVisibility} visibility - Required grants
 * @param {boolean} deferred - Whether the reply answers a request
 * @returns {boolean} Whether the person may see it.
 */
export const canReceiveReply = (person, visibility, deferred) => {
  const { ownerOnly, requiredRoles, requiredPermission } = visibility;
  if (ownerOnly && !can(person, 'instance.owner')) {
    return false;
  }
  if (requiredRoles?.length && !matchesRoles(person, requiredRoles)) {
    return false;
  }
  if (requiredPermission === 'queue') {
    return may(person, 'queue');
  }
  if (requiredPermission === 'job.approve' && !visibility.projectId) {
    return can(person, requiredPermission, { scope: 'system' });
  }
  if (requiredPermission) {
    return can(person, requiredPermission);
  }
  return !deferred || can(person, 'chat.ask') || may(person, 'request');
};
