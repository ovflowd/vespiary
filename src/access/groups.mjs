import { PERSON_ACTIONS } from '#services/constants.mjs';

/**
 * @import {
 *   Membership,
 *   Permission,
 *   PermissionScope,
 *   PersonRole,
 * } from '#services/types.d.ts'
 */

/** @import { Principal as ImportedPrincipal } from './types.d.ts' */
/** @typedef {ImportedPrincipal} Principal */

/**
 * The groups that always exist. Each list is written out: a new permission
 * must reach nobody through an update.
 *
 * @type {Readonly<Record<string, { name: string, permissions: readonly Permission[] }>>}
 */
export const GROUPS = Object.freeze({
  owner: {
    name: 'Owner',
    permissions: [
      'ask',
      'request',
      'approve',
      'queue',
      'steer',
      'operate',
      'manage',
      'own',
      'land',
    ],
  },
  approver: {
    name: 'Approver (older)',
    permissions: ['ask', 'request', 'approve', 'queue'],
  },
  admin: {
    name: 'Admin',
    permissions: [
      'ask',
      'request',
      'approve',
      'queue',
      'steer',
      'operate',
      'manage',
      'land',
    ],
  },
  developer: {
    name: 'Developer',
    permissions: ['ask', 'request', 'approve', 'queue', 'steer', 'land'],
  },
  write: { name: 'Write', permissions: ['ask', 'request', 'queue', 'steer'] },
  sre: { name: 'SRE', permissions: ['ask', 'operate'] },
  triage: { name: 'Triage', permissions: ['ask', 'request'] },
  read: { name: 'Read', permissions: ['ask'] },
});

/** @type {Record<PersonRole, string>} */
export const GROUP_OF_ROLE = {
  owner: 'owner',
  approver: 'approver',
  member: 'triage',
  observer: 'read',
};

/**
 * The groups that roles stand for, each for every project.
 *
 * @param {readonly string[]} roles - The roles
 * @returns {Membership[]} The memberships; a group without a name that gives
 * nothing when this version knows none of the roles
 */
export const groupsOfRoles = roles => {
  const known = roles.flatMap(role => {
    const group = Object.hasOwn(GROUP_OF_ROLE, role)
      ? GROUP_OF_ROLE[/** @type {PersonRole} */ (role)]
      : null;

    return group
      ? [
          {
            group,
            name: GROUPS[group].name,
            permissions: [...GROUPS[group].permissions],
            projects: null,
          },
        ]
      : [];
  });

  return known.length > 0
    ? known
    : [{ group: null, name: null, permissions: [], projects: null }];
};

/** @type {ReadonlySet<string | null>} */
const ROLE_GROUPS = new Set(Object.values(GROUP_OF_ROLE));

/**
 * Whether somebody's groups are more than roles can say: one for some
 * projects, one an owner made, or none at all.
 *
 * @param {readonly Membership[]} groups - Their memberships
 * @returns {boolean} False also for a list of actions from before groups
 */
export const isBeyondRoles = groups =>
  groups.length === 0 ||
  groups.some(
    ({ group, projects }) =>
      group !== null && (projects !== null || !ROLE_GROUPS.has(group))
  );

/**
 * What somebody was given, one entry per group they are in. A list of actions
 * of their own, from before groups, is a group without a name.
 *
 * @param {Principal} person - The person
 * @returns {readonly Membership[]} Their memberships, none for somebody in no
 * group
 */
export const grantsOf = ({ roles, permissions, groups }) => {
  if (groups) {
    return groups;
  }

  if (permissions && !roles.includes('owner')) {
    return [
      {
        group: null,
        name: null,
        permissions: PERSON_ACTIONS.filter(action =>
          permissions.actions.includes(action)
        ),
        projects: permissions.projects,
      },
    ];
  }

  return groupsOfRoles(roles);
};

/**
 * Whether a membership is for a project.
 *
 * @param {Membership} grant - The membership
 * @param {PermissionScope['project']} project - The project, null for what
 * belongs to none, undefined for anywhere
 * @returns {boolean} True when it is
 */
const covers = ({ projects }, project) =>
  project === undefined ||
  projects === null ||
  (project !== null &&
    [project.id, project.name].some(name => projects.includes(name)));

/**
 * Whether one of somebody's groups gives a permission in a project. The
 * permission and the project have to come from the same group.
 *
 * @param {Principal} person - The person
 * @param {Permission} permission - The permission
 * @param {PermissionScope['project']} [project] - Where; null for what belongs
 * to no project, undefined for anywhere
 * @returns {boolean} True when one does
 */
export const isGranted = (person, permission, project) =>
  grantsOf(person).some(
    grant => grant.permissions.includes(permission) && covers(grant, project)
  );

/**
 * Whether a membership lets somebody approve what belongs to no project, which
 * can change the server: a system upgrade, a file on a machine. Of the
 * built-in groups only `Owner` and `Approver (older)` do, which are from before
 * the other built-in roles. A narrowed token without the switch for it takes
 * that from every membership (`server`).
 *
 * @param {Membership} grant - The membership
 * @returns {boolean} True when it does
 */
export const approvesForServer = ({ group, permissions, projects, server }) =>
  server !== false &&
  projects === null &&
  permissions.includes('approve') &&
  (group === 'owner' ||
    group === 'approver' ||
    !Object.hasOwn(GROUPS, String(group)));

/**
 * Whether somebody has a permission for what belongs to no project. Not every
 * `approve` held everywhere counts (`approvesForServer`).
 *
 * @param {Principal} person - The person
 * @param {Permission} permission - The permission
 * @returns {boolean} True when they do
 */
export const isGrantedEverywhere = (person, permission) =>
  permission === 'approve'
    ? grantsOf(person).some(approvesForServer)
    : isGranted(person, permission, null);

/**
 * The projects a permission is granted in.
 *
 * @param {Principal} person - The person
 * @param {Permission} permission - The permission
 * @returns {string[] | null} The projects, by id or name; null for all
 */
export const grantedIn = (person, permission) => {
  const lists = grantsOf(person).flatMap(({ permissions, projects }) =>
    permissions.includes(permission) ? [projects] : []
  );

  return lists.includes(null) ? null : lists.flatMap(list => list ?? []);
};

/**
 * Whether chat and notices may show somebody a project. Every group gives
 * that. A list of actions from before groups gives it with `ask` only, and
 * must not start to show more.
 *
 * @param {Principal} person - The person
 * @param {PermissionScope['project']} [project] - Which, as for `isGranted`
 * @returns {boolean} True when they may
 */
export const isShown = (person, project) =>
  grantsOf(person).some(
    grant =>
      (grant.group !== null || grant.permissions.includes('ask')) &&
      covers(grant, project)
  );

/**
 * Whether somebody may approve somewhere because of a group. A list of
 * actions from before groups does not count: the places that ask this went by
 * the role alone.
 *
 * @param {Principal} person - The person
 * @returns {boolean} True when a group lets them
 */
export const approvesByGroup = person =>
  grantsOf(person).some(
    grant => grant.group !== null && grant.permissions.includes('approve')
  );
