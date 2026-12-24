import { PERSON_ROLES } from '#services/constants.mjs';
import { effectivePermissions, may } from '#services/permissions.mjs';

import { approvesByGroup, grantsOf, isGranted, isShown } from './groups.mjs';

/** @import { Person, PersonAction } from '#services/types.d.ts' */
/** @typedef {import('./groups.mjs').Principal} Principal */
/** @typedef {{scope:'system'|'project'|'node'|'integration'|'person', id?:string, name?:string}} Resource */
/** @typedef {{permission:string, resource:Resource, recipientIds?:readonly string[], requiredRoles?:readonly string[]}} AccessEvent */

const reads = new Set(['activity', 'update']);
const writes = new Map([
  ['approval', 'job.approve'],
  ['request', 'request.answer'],
  ['terms', 'integration.manage'],
  ['account', 'integration.manage'],
  ['node', 'node.manage'],
]);

/**
 * @param {Resource} [resource] - Scope of the operation
 * @returns {import('#services/types.d.ts').PermissionScope['project']} Current project grant target
 */
const projectOf = resource => {
  if (resource?.scope === 'project') {
    const id = resource.id ?? '';
    return { id, name: resource.name ?? id };
  }
  return resource?.scope === 'system' ? null : undefined;
};

/**
 * @param {Principal} person - Current identity
 * @param {string} kind - Notification category
 * @param {Resource} [resource] - Scope of the notice
 */
const receives = (person, kind, resource) => {
  if (resource?.scope === 'person') {
    return true;
  }
  const feature = writes.get(kind);
  if (feature) {
    return can(person, feature, resource);
  }
  if (resource?.scope === 'project') {
    if (reads.has(kind)) {
      return can(person, 'job.view', resource);
    }
    if (kind === 'job' || kind === 'ci' || kind === 'alert') {
      const project = projectOf(resource);
      return (
        may(person, 'request', { project }) ||
        can(person, 'job.approve', resource)
      );
    }
    return can(person, 'settings.edit', resource);
  }
  return can(person, 'settings.edit', resource);
};

/**
 * The permission each operation needs, or null where seeing the project is
 * enough. What is missing here is for owners only.
 *
 * @type {Map<string, PersonAction | null>}
 */
const operations = new Map([
  ['project.view', null],
  ['job.view', null],
  ['chat.ask', 'ask'],
  ['job.approve', 'approve'],
]);

/**
 * Whether somebody may do something. Notices, approvals and routes all ask
 * here, so nobody is offered what they would then be refused.
 * @param {Principal} person - Current identity
 * @param {string} permission - Feature permission
 * @param {Resource} [resource] - Scope of the operation
 * @returns {boolean} Whether the identity has the grant
 */
export const can = (person, permission, resource) => {
  if (
    resource?.scope === 'person' &&
    (!resource.id || person.id !== resource.id)
  ) {
    return false;
  }
  if (person.roles.includes('owner')) {
    return true;
  }
  if (grantsOf(person).length === 0) {
    return false;
  }
  if (permission.startsWith('notifications.receive:')) {
    return receives(
      person,
      permission.slice('notifications.receive:'.length),
      resource
    );
  }
  const needed = operations.get(permission);
  if (needed === undefined) {
    return false;
  }
  const project = projectOf(resource);
  return needed === null
    ? isShown(person, project)
    : isGranted(person, needed, project);
};

/**
 * Whether a role selects somebody, as in a message to `role:approver`. That
 * one means everybody whose group lets them approve; owners have a role of
 * their own.
 * @param {Principal} person - Current identity
 * @param {readonly string[]} roles - Required legacy roles
 */
export const matchesRoles = (person, roles) =>
  person.roles.some(role => roles.includes(role)) ||
  (roles.includes('approver') &&
    !person.roles.includes('owner') &&
    approvesByGroup(person));

/**
 * Resolve the live audience for a scoped event. The supplied directory or
 * principal snapshot must have been loaded at the point of delivery or read.
 * @template {Principal} T
 * @param {AccessEvent} event - Scope and required permission
 * @param {readonly T[]} people - Current identities
 * @returns {T[]} Authorized recipients
 */
export const recipientsFor = (event, people) =>
  people.filter(
    person =>
      (!event.recipientIds ||
        (person.id && event.recipientIds.includes(person.id))) &&
      (!event.requiredRoles || matchesRoles(person, event.requiredRoles)) &&
      can(person, event.permission, event.resource)
  );

/**
 * Bind directory queries to the access policy.
 * @param {{list:()=>Promise<Person[]>}} people - Live people directory
 */
export const accessFor = people => ({
  /**
   * @param {string} permission - Feature permission
   * @param {Resource} resource - Requested scope
   */
  async peopleWith(permission, resource) {
    const current = await people.list();
    return recipientsFor({ permission, resource }, current);
  },
});

/**
 * Policy inputs used to authorize reads from persisted chat rows.
 * @param {Principal} person - Current identity
 */
export const historyGrants = person => ({
  owner: can(person, 'instance.owner'),
  roles: PERSON_ROLES.filter(role => matchesRoles(person, [role])),
  ...effectivePermissions(person),
});

/**
 * @param {{id:string,name:string}|null} project - Related project
 * @returns {Resource} Project or system scope
 */
export const projectResource = project =>
  project ? { scope: 'project', ...project } : { scope: 'system' };
