import { fromFlag, fromJson } from '#store/columns.mjs';

import { namesOf } from './identity-names.mjs';
import { provenOf } from './identity-proofs.mjs';
import { accessValues, readMemberships } from './memberships.mjs';

/** @import { Row, Store } from '#store/types.d.ts' */
/** @import { AccessColumns } from './memberships.mjs' */
/** @import { Membership, Person } from './types.d.ts' */

/**
 * Adds the names of the projects memberships are for, as they hold ids.
 *
 * @param {Store} store - The store
 * @param {Membership[][]} memberships - The memberships of each person
 * @returns {Promise<Membership[][]>} The same, with names
 */
const withProjectNames = async (store, memberships) => {
  if (memberships.flat().every(({ projects }) => projects === null)) {
    return memberships;
  }

  const rows = await store.all('SELECT id, name FROM projects');
  const names = new Map(rows.map(({ id, name }) => [id, name]));

  return memberships.map(groups =>
    groups.map(membership =>
      membership.projects
        ? {
            ...membership,
            projectNames: membership.projects.map(id => names.get(id) ?? id),
          }
        : membership
    )
  );
};

/**
 * Maps `people` rows, each with what the person may do.
 *
 * @param {Store} store - The store, for the groups they are in
 * @param {Row[]} rows - The rows
 * @returns {Promise<Person[]>} The people, in the rows' order
 */
export const toPeople = async (store, rows) => {
  const read = await readMemberships(store, /** @type {any} */ (rows));
  const memberships = await withProjectNames(store, read);

  return rows.map((row, index) => ({
    id: row.id,
    name: row.name,
    roles: fromJson(row.roles, []),
    aliases: fromJson(row.aliases, []),
    description: row.description ?? '',
    permissions: fromJson(row.permissions, null),
    groups: memberships[index] ?? [],
    identities: fromJson(row.identities, {}),
    identityNames: namesOf(row),
    provenIdentities: provenOf(row),
    preferDm: fromFlag(row.prefer_dm),
    createdAt: Number(row.created_at),
  }));
};

/**
 * Somebody as they would be with other rights, which are not stored yet.
 *
 * @param {Store} store - The store, for the groups and projects
 * @param {Person} person - The person
 * @param {AccessColumns} access - What their columns would say
 * @returns {Promise<Person>} The person with those rights
 */
export const withAccess = async (store, person, access) => {
  const [roles, permissions, memberOf] = accessValues(access);
  const read = await readMemberships(store, [
    { roles, permissions, member_of: memberOf },
  ]);
  const [groups = []] = await withProjectNames(store, read);

  return {
    ...person,
    roles: access.roles,
    permissions: access.permissions,
    groups,
  };
};

/**
 * Reads a person by id, inside a transaction as the transaction sees them.
 *
 * @param {{ store: Store }} deps - The store
 * @param {string} id - The person's id
 * @returns {Promise<Person | null>} The person, or null when they are gone
 */
export const personById = async ({ store }, id) => {
  const row = await store.get('SELECT * FROM people WHERE id = ?', [id]);
  const [person = null] = await toPeople(store, row ? [row] : []);

  return person;
};
