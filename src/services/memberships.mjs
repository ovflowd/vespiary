import { hash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { z } from 'zod';

import {
  GROUP_OF_ROLE,
  GROUPS,
  grantsOf,
  isBeyondRoles,
  isGranted,
  isGrantedEverywhere,
} from '#access/groups.mjs';
import { invalid } from '#core/errors.mjs';
import { fromJson, toJson } from '#store/columns.mjs';

import { canonical } from './catalog/canonical.mjs';
import { CHAT_KINDS, PERSON_ACTIONS } from './constants.mjs';
import { assertProjectsKnown, nameKey } from './people-basics.mjs';

/** @import { Row, Store } from '#store/types.d.ts' */
/**
 * @import {
 *   Membership,
 *   Person,
 *   PersonPermissions,
 *   PersonRole,
 *   ServiceDeps,
 * } from './types.d.ts'
 */

/** @typedef {Pick<PersonPermissions, 'chats' | 'channels'>} ChatLimits */
/** @typedef {ChatLimits & Partial<PersonPermissions>} GivenPermissions */

/**
 * The columns of `people` that say what somebody may do. `roles` and
 * `permissions` are all that versions before groups know, so they never say
 * more than `memberOf` does. Only "in no group" they cannot say: whoever is in
 * none may still sign in there and read what belongs to no project.
 * `memberOf` is null while the older two count.
 *
 * @typedef {{ groups: Pick<Membership, 'group' | 'projects'>[], old: string }} MemberOf
 * @typedef {{ roles: PersonRole[], permissions: PersonPermissions | null, memberOf: MemberOf | null }} AccessColumns
 */

/**
 * The memberships `people` are created and changed with. The projects have to
 * be said: leaving them out must not mean all of them.
 */
export const membershipList = z
  .array(
    z.strictObject({
      group: z.string().trim().min(1).max(64),
      projects: z
        .array(z.string().trim().min(1).max(100))
        .min(1)
        .max(64)
        .nullable(),
    })
  )
  .max(32);

/** @type {Record<string, PersonRole>} */
const ROLE_OF_GROUP = Object.fromEntries(
  Object.entries(GROUP_OF_ROLE).map(([role, group]) => [
    group,
    /** @type {PersonRole} */ (role),
  ])
);

/**
 * What the older columns held when `member_of` was written. A version before
 * groups changes them and leaves `member_of` alone, which then no longer
 * counts: somebody it demoted must not come back.
 *
 * @param {readonly string[]} roles - The roles
 * @param {PersonPermissions | null} permissions - The own permissions
 * @returns {string} Their fingerprint
 */
const fingerprint = (roles, permissions) =>
  hash('sha256', canonical([roles, permissions]));

/**
 * The groups owners made, by id. An action this version does not know, saved
 * by a newer one, is left out.
 *
 * @param {Store} store - The store
 * @returns {Promise<Map<string, Pick<Membership, 'name' | 'permissions'>>>}
 * Their names and permissions
 */
const ownGroups = async store => {
  const rows = await store.all('SELECT * FROM access_groups');

  return new Map(
    rows.map(row => {
      const saved = fromJson(row.permissions, []);

      return [
        row.id,
        {
          name: row.name,
          permissions: PERSON_ACTIONS.filter(action => saved.includes(action)),
        },
      ];
    })
  );
};

/**
 * Reads what people may do from their rows: from the groups they were saved
 * with, or from their roles and own permissions when those are older or were
 * changed since by a version before groups.
 *
 * @param {Store} store - The store
 * @param {Pick<Row, 'roles' | 'permissions' | 'member_of'>[]} rows - The rows
 * @returns {Promise<Membership[][]>} The memberships of each
 */
export const readMemberships = async (store, rows) => {
  const people = rows.map(row => {
    const roles = fromJson(row.roles, []);
    const permissions = fromJson(row.permissions, null);
    /** @type {MemberOf | null} */
    const saved = fromJson(row.member_of, null);
    const current = saved?.old === fingerprint(roles, permissions);

    return { roles, permissions, saved: current ? saved.groups : null };
  });
  const custom = people.some(({ saved }) =>
    saved?.some(({ group }) => !Object.hasOwn(GROUPS, String(group)))
  );
  let own = new Map();

  if (custom) {
    own = await ownGroups(store);
  }

  return people.map(({ roles, permissions, saved }) =>
    saved
      ? saved.flatMap(({ group, projects }) => {
          const known = GROUPS[String(group)] ?? own.get(group);

          return known
            ? [
                {
                  group,
                  name: known.name,
                  permissions: [...known.permissions],
                  projects,
                },
              ]
            : [];
        })
      : [...grantsOf({ roles, permissions })]
  );
};

/**
 * The chats somebody is limited to.
 *
 * @param {ChatLimits | null} permissions - Where they stand
 * @returns {ChatLimits | null} The limits, or null when there are none
 */
export const limitsOf = permissions =>
  permissions &&
  (permissions.channels !== null ||
    CHAT_KINDS.some(kind => !permissions.chats.includes(kind)))
    ? { chats: permissions.chats, channels: permissions.channels }
    : null;

/**
 * What versions before groups may be told of some groups: one list of
 * actions for one list of projects, so only the actions that hold in all of
 * them. For every project, `approve` also answers what belongs to none there.
 *
 * @param {readonly Membership[]} groups - The memberships
 * @returns {Pick<PersonPermissions, 'actions' | 'projects'>} That list
 */
const heldThroughout = groups => {
  const everywhere = groups.some(({ projects }) => projects === null);
  const named = [...new Set(groups.flatMap(({ projects }) => projects ?? []))];
  const places = everywhere ? [null] : named;

  return {
    // Without a place, "in all of them" would be true of every action.
    actions: PERSON_ACTIONS.filter(
      action =>
        places.length > 0 &&
        places.every(place =>
          place === null
            ? isGrantedEverywhere({ roles: [], groups }, action)
            : isGranted({ roles: [], groups }, action, {
                id: place,
                name: place,
              })
        )
    ),
    projects: everywhere ? null : named,
  };
};

/**
 * The columns of somebody in groups, with what versions before groups read:
 * the role when the groups are roles by another name, otherwise `observer`
 * with the list it can be told. An owner has no chat limits.
 *
 * @param {readonly Membership[]} groups - The memberships
 * @param {ChatLimits | null} limits - The chats they are limited to
 * @returns {AccessColumns} The columns
 */
export const inGroups = (groups, limits) => {
  const named = groups.flatMap(({ group, projects }) => {
    const role = projects === null ? ROLE_OF_GROUP[String(group)] : undefined;

    return role ? [role] : [];
  });
  const owner = named.includes('owner');
  const plain = named.length > 0 && named.length === groups.length;
  /** @type {PersonRole[]} */
  const roles = owner || plain ? named : ['observer'];
  const permissions =
    owner || (plain && !limits)
      ? null
      : {
          ...heldThroughout(groups),
          chats: limits?.chats ?? [...CHAT_KINDS],
          channels: limits?.channels ?? null,
        };

  return {
    roles,
    permissions,
    memberOf: {
      groups: groups.map(({ group, projects }) => ({ group, projects })),
      old: fingerprint(roles, permissions),
    },
  };
};

/**
 * The list of actions of their own somebody has from before groups. An owner
 * keeps one without any effect, until they stop being an owner.
 *
 * @param {Person} person - The person
 * @returns {PersonPermissions | null} The list, or null when their groups or
 * roles count
 */
const ownListOf = ({ roles, permissions, groups }) =>
  roles.includes('owner') || groups.some(({ group }) => group === null)
    ? permissions
    : null;

/**
 * That list after a change.
 *
 * @param {PersonPermissions | null} own - The list they have
 * @param {GivenPermissions | null | undefined} given - What the change says of
 * permissions; without actions, it only limits the chats
 * @returns {PersonPermissions | null} The list they have then
 */
const ownListAfter = (own, given) => {
  if (given?.actions) {
    return /** @type {PersonPermissions} */ (given);
  }

  if (!own || given === undefined) {
    return own;
  }

  return given && { ...own, chats: given.chats, channels: given.channels };
};

/**
 * Finds a group by id or name, in any case. As written, a group an owner made
 * before there was a built-in one of that name comes before the built-in id.
 *
 * @param {Map<string, Pick<Membership, 'name' | 'permissions'>>} own - The
 * groups owners made
 * @param {string} idOrName - What it was called
 * @returns {Omit<Membership, 'projects'>} The group
 */
const findGroup = (own, idOrName) => {
  const key = nameKey(idOrName);
  const builtIn = Object.entries(GROUPS);
  const found = [
    ...[...own].filter(([, { name }]) => name === idOrName),
    ...builtIn.filter(([id]) => id === idOrName),
    ...own,
    ...builtIn,
  ].find(([id, { name }]) => id === key || nameKey(String(name)) === key);

  if (!found) {
    throw invalid(`unknown group ${idOrName}`);
  }

  const [group, { name, permissions }] = found;

  return { group, name, permissions: [...permissions] };
};

/**
 * Finds the ids of the projects a membership names. One the person already
 * has passes even when it was deleted since, so another change does not fail
 * on it.
 *
 * @param {Row[]} projects - Every project
 * @param {string[]} names - Ids or names
 * @param {readonly Membership[]} held - What they are in now
 * @returns {string[]} The ids, each once
 */
const projectIds = (projects, names, held) => {
  const ids = names.map(name => {
    const project =
      projects.find(({ id }) => id === name) ??
      projects.find(row => row.name === name);

    if (project) {
      return String(project.id);
    }

    // Not a name from before groups: another project may take it one day.
    if (held.some(item => item.group && item.projects?.includes(name))) {
      return name;
    }

    throw invalid(`unknown project ${name}`);
  });

  return [...new Set(ids)];
};

/**
 * Checks the groups somebody is to be in.
 *
 * @param {ServiceDeps} deps - The store
 * @param {z.output<typeof membershipList>} input - Groups and projects, each
 * by id or name
 * @param {readonly Membership[]} held - What they are in now
 * @returns {Promise<Membership[]>} The memberships
 */
const findMemberships = async ({ store }, input, held) => {
  const own = await ownGroups(store);
  const projects = await store.all('SELECT id, name FROM projects');
  const found = input.map(({ group: idOrName, projects: names }) => {
    const group = findGroup(own, idOrName);

    // It is there for whoever was an approver before groups.
    if (
      group.group === 'approver' &&
      !held.some(({ group: current }) => current === 'approver')
    ) {
      throw invalid(
        `${group.name} is only for those who are in it already: use a group of your own`
      );
    }

    return { ...group, projects: names && projectIds(projects, names, held) };
  });

  if (new Set(found.map(({ group }) => group)).size < found.length) {
    throw invalid('a group is given twice');
  }

  return found;
};

/**
 * Whether roles and permissions are the very ones a person in groups is shown
 * with, as an import of an export sends them. An export names the projects,
 * and leaves out deleted ones.
 *
 * @param {ServiceDeps} deps - The store
 * @param {Person} person - The person as they are
 * @param {PersonRole[] | undefined} roles - The roles sent
 * @param {GivenPermissions | null | undefined} permissions - The permissions
 * sent
 * @returns {Promise<boolean>} True when they are
 */
const isAsShown = async ({ store }, person, roles, permissions) => {
  if (ownListOf(person) || !isDeepStrictEqual(roles, person.roles)) {
    return false;
  }

  if (!permissions?.projects || !person.permissions?.projects) {
    return isDeepStrictEqual(permissions, person.permissions);
  }

  const known = await store.all('SELECT id, name FROM projects');
  const sent = projectIds(known, permissions.projects, person.groups);
  const [now, shown] = [sent, person.permissions.projects].map(ids =>
    ids.filter(id => known.some(project => project.id === id))
  );

  return isDeepStrictEqual(
    { ...permissions, projects: now },
    { ...person.permissions, projects: shown }
  );
};

/**
 * Refuses what would make the role stored beside groups count. It is made up,
 * and would be for every project: at once when it is sent back alone, as a
 * page from before groups does with every change, or once a list of actions
 * given without roles is cleared again. Refuses an empty list for somebody in
 * no group too, even with roles: it would let them read again without a word.
 *
 * @param {Person} person - The person as they are
 * @param {PersonRole[] | undefined} roles - The roles sent
 * @param {GivenPermissions | null | undefined} permissions - The permissions
 * sent; null says that the roles are meant
 * @returns {void}
 */
const assertNotMadeUp = (person, roles, permissions) => {
  const { name, groups } = person;
  const list = permissions?.actions;
  const madeUp = list
    ? !roles || (groups.length === 0 && list.length === 0)
    : permissions !== null && isDeepStrictEqual(roles, person.roles);

  if (!madeUp || !isBeyondRoles(groups)) {
    return;
  }

  const change =
    groups.length > 0
      ? `${name} is in groups: change those`
      : `${name} is in no group: put them in one`;

  if (!list) {
    throw invalid(`${change}, or leave out the roles they are shown with`);
  }

  throw invalid(
    roles
      ? `${change}, or give the role without a list of actions`
      : `${change} instead of giving a list of actions`
  );
};

/**
 * What a person's columns become when roles or permissions are saved, or
 * neither. Roles are groups for every project, and a list of actions replaces
 * all of them, as before groups.
 *
 * @param {Person} person - The person as they are
 * @param {PersonRole[] | undefined} roles - The new roles
 * @param {GivenPermissions | null | undefined} permissions - The new
 * permissions
 * @returns {AccessColumns} The columns
 */
const accessAfter = (person, roles, permissions) => {
  const own = ownListOf(person);
  const list = ownListAfter(own, permissions);
  const nextRoles = roles ?? person.roles;

  if (list) {
    return { roles: nextRoles, permissions: list, memberOf: null };
  }

  const groups = own || roles ? grantsOf({ roles: nextRoles }) : person.groups;

  // Roles only another version knows stay as they are.
  return groups.some(({ group }) => group === null)
    ? { roles: nextRoles, permissions: null, memberOf: null }
    : inGroups(
        groups,
        limitsOf(permissions === undefined ? person.permissions : permissions)
      );
};

/**
 * Checks a change of what a person may do, and works out their columns.
 *
 * @param {ServiceDeps} deps - The store
 * @param {Person} person - The person as they are
 * @param {{ roles?: PersonRole[], permissions?: GivenPermissions | null, groups?: z.output<typeof membershipList> }} change
 * - What to change
 * @returns {Promise<AccessColumns>} The columns
 */
export const nextAccess = async (
  deps,
  person,
  { roles: given, permissions, groups }
) => {
  const roles = given && [...new Set(given)];
  const newList =
    permissions?.actions && !isDeepStrictEqual(permissions, person.permissions);

  if (!groups) {
    const shown = await isAsShown(deps, person, roles, permissions);

    if (shown) {
      return inGroups(person.groups, limitsOf(person.permissions));
    }

    assertNotMadeUp(person, roles, permissions);

    if (newList) {
      await assertProjectsKnown(
        deps,
        /** @type {PersonPermissions} */ (permissions),
        person.permissions
      );
    }

    return accessAfter(person, roles, permissions);
  }

  if (roles || newList) {
    throw invalid(
      'groups say what a person may do: leave out roles, and let permissions only limit chats and channels'
    );
  }

  const found = await findMemberships(deps, groups, person.groups);

  return inGroups(
    found,
    limitsOf(permissions === undefined ? person.permissions : permissions)
  );
};

/**
 * The values of `roles`, `permissions` and `member_of`, which are always
 * written together.
 *
 * @param {AccessColumns} access - The columns
 * @returns {[string, string | null, string | null]} Their values
 */
export const accessValues = ({ roles, permissions, memberOf }) => [
  toJson(roles),
  permissions && toJson(permissions),
  memberOf && toJson(memberOf),
];
