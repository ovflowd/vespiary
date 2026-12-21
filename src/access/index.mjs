import { effectivePermissions, may } from '#services/permissions.mjs';

/** @import { Person, PersonPermissions } from '#services/types.d.ts' */
/** @typedef {{roles:readonly string[], permissions?:PersonPermissions|null, id?:string}} Principal */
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

const operations = new Map([
  ['project.view', 'ask'],
  ['job.view', 'ask'],
  ['chat.ask', 'ask'],
  ['job.approve', 'approve'],
]);
const administrative = new Set([
  'request.answer',
  'settings.edit',
  'integration.manage',
  'node.manage',
]);

/**
 * Temporary presets and personal grants, behind the feature-permission API.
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
  if (permission.startsWith('notifications.receive:')) {
    return receives(
      person,
      permission.slice('notifications.receive:'.length),
      resource
    );
  }
  if (permission === 'decision.answer') {
    return person.roles.includes('admin');
  }
  const project = projectOf(resource);
  const admin =
    person.roles.includes('admin') && inAdministrativeScope(person, project);
  if (administrative.has(permission)) {
    return admin;
  }
  const action = operations.get(permission);
  return Boolean(
    action &&
    (admin || may(person, /** @type {'ask'|'approve'} */ (action), { project }))
  );
};

/**
 * @param {Principal} person - Current identity
 * @param {ReturnType<typeof projectOf>} project - The affected project, if any
 */
const inAdministrativeScope = (person, project) => {
  const { projects } = effectivePermissions(person);
  return (
    projects === null ||
    Boolean(
      project &&
      [project.id, project.name].some(name => projects.includes(name))
    )
  );
};

/**
 * Match persisted role selectors while migrating legacy chat access.
 * @param {Principal} person - Current identity
 * @param {readonly string[]} roles - Required legacy roles
 */
export const matchesRoles = (person, roles) =>
  person.roles.some(role => roles.includes(role));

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
  roles: person.roles,
  ...effectivePermissions(person),
});

/**
 * @param {{id:string,name:string}|null} project - Related project
 * @returns {Resource} Project or system scope
 */
export const projectResource = project =>
  project ? { scope: 'project', ...project } : { scope: 'system' };
