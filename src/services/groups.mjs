import { z } from 'zod';

import { GROUPS } from '#access/groups.mjs';
import { ID_PREFIX } from '#core/constants.mjs';
import { conflict, invalid, notFound } from '#core/errors.mjs';
import { newId } from '#core/ids.mjs';
import { bindOperations } from '#core/operations.mjs';
import { parseInput } from '#core/validation.mjs';
import { fromJson, num, toJson } from '#store/columns.mjs';

import { PERSON_ACTIONS, PERSON_ROLES } from './constants.mjs';
import { accessValues, inGroups, limitsOf } from './memberships.mjs';
import { lockPeople, nameKey } from './people-checks.mjs';
import { toPeople } from './people-read.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { Group, PeopleService, Person, ServiceDeps } from './types.d.ts' */
/** @import { BoundOperations } from './types.d.ts' */

/** @typedef {ServiceDeps & { people: PeopleService }} GroupsDeps */
/**
 * What must hold of a change: told the group before and after it, and who is
 * in it, it throws to refuse.
 *
 * @typedef {(before: Group, after: Group, members: Person[]) => Promise<void> | void} GroupCheck
 */

/**
 * Names nobody can give: those of the built-in groups, and of the older roles,
 * which would say something else than they mean.
 */
const RESERVED = new Set([
  ...Object.keys(GROUPS),
  ...Object.values(GROUPS).map(({ name }) => nameKey(name)),
  ...PERSON_ROLES,
]);

const fields = {
  name: z.string().trim().min(1).max(64),
  permissions: z
    .array(z.enum(PERSON_ACTIONS))
    .max(PERSON_ACTIONS.length)
    .describe('With none, whoever is in the group may only look.'),
};

export const createGroupSchema = z.strictObject(fields);
export const updateGroupSchema = z.strictObject(fields).partial();

/**
 * Maps an `access_groups` row.
 *
 * @param {Row} row - The row
 * @returns {Group} The group
 */
const toGroup = row => {
  const saved = fromJson(row.permissions, []);

  return {
    id: row.id,
    name: row.name,
    builtIn: false,
    permissions: PERSON_ACTIONS.filter(action => saved.includes(action)),
    createdAt: num(row.created_at),
    updatedAt: num(row.updated_at),
  };
};

/**
 * Lists the groups: first those that always exist, then the owners' own by
 * name.
 *
 * @param {ServiceDeps} deps - The store
 * @returns {Promise<Group[]>} The groups
 */
const list = async ({ store }) => {
  const rows = await store.all('SELECT * FROM access_groups ORDER BY name');

  return [
    ...Object.entries(GROUPS).map(([id, { name, permissions }]) => ({
      id,
      name,
      builtIn: true,
      permissions: [...permissions],
      createdAt: null,
      updatedAt: null,
    })),
    ...rows.map(toGroup),
  ];
};

/**
 * Reads one of the owners' own groups, to change it.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} id - The group's id
 * @returns {Promise<Group>} The group
 */
const ownGroup = async (deps, id) => {
  const groups = await list(deps);
  const group = groups.find(item => item.id === id);

  if (!group) {
    throw notFound(`group ${id} not found`);
  }

  if (group.builtIn) {
    throw conflict(
      `${group.name} is built in and stays as it is: make a group of your own`
    );
  }

  return group;
};

/**
 * Refuses a name that another group has, in any case, or that is reserved. A
 * group keeps its own, though a built-in one has taken it since.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} name - The name
 * @param {string} [selfId] - The group that takes it, if it exists
 * @returns {Promise<void>}
 */
const assertNameFree = async (deps, name, selfId) => {
  const groups = await list(deps);
  const own = groups.find(item => item.id === selfId);

  if (own && nameKey(own.name) === nameKey(name)) {
    return;
  }

  if (RESERVED.has(nameKey(name))) {
    throw invalid(`${name} is reserved: choose another name`);
  }

  if (
    groups.some(
      item => item.id !== selfId && nameKey(item.name) === nameKey(name)
    )
  ) {
    throw conflict(`group ${name} already exists`);
  }
};

/**
 * The people in a group.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} id - The group's id
 * @returns {Promise<Person[]>} The people, by name
 */
const membersOf = async ({ store }, id) => {
  const rows = await store.all('SELECT * FROM people ORDER BY name');
  const people = await toPeople(store, rows);

  return people.filter(({ groups }) =>
    groups.some(({ group }) => group === id)
  );
};

/**
 * Makes a group.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {z.input<typeof createGroupSchema>} input - Its name and permissions
 * @returns {Promise<Group>} The group
 */
const create = async (deps, input) => {
  const data = parseInput(createGroupSchema, input, 'group');
  const { store, tx, clock } = deps;
  const id = newId(ID_PREFIX.group);

  return tx.run(async () => {
    await lockPeople(deps);
    await assertNameFree(deps, data.name);
    await store.run(
      `INSERT INTO access_groups (id, name, permissions, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)`,
      [id, data.name, toJson(data.permissions), clock.now(), clock.now()]
    );

    return ownGroup(deps, id);
  });
};

/**
 * Changes a group. Whoever is in it is written again in the same transaction,
 * even when nothing of theirs changes: versions before groups must not read
 * more than the group still gives, and a notice about to go out waits on
 * their row. Then each is told, which ends what they have open.
 *
 * @param {GroupsDeps} deps - The store, transactor, clock and people
 * @param {string} id - The group's id
 * @param {z.input<typeof updateGroupSchema>} patch - What to change
 * @param {{ check?: GroupCheck }} [options] - What must hold of the change,
 * checked before anything is written
 * @returns {Promise<Group>} The group
 */
const update = async (deps, id, patch, options = {}) => {
  const data = parseInput(updateGroupSchema, patch, 'group update');
  const { store, tx, clock } = deps;
  const { group, members } = await tx.run(async () => {
    await lockPeople(deps);

    const before = await ownGroup(deps, id);
    const next = { ...before, ...data };
    const { name, permissions } = next;

    await assertNameFree(deps, name, id);

    if (options.check) {
      const held = await membersOf(deps, id);

      await options.check(before, next, held);
    }

    await store.run(
      'UPDATE access_groups SET name = ?, permissions = ?, updated_at = ? WHERE id = ?',
      [name, toJson(permissions), clock.now(), id]
    );

    const people = await membersOf(deps, id);

    for (const person of people) {
      const access = inGroups(person.groups, limitsOf(person.permissions));

      await store.run(
        'UPDATE people SET roles = ?, permissions = ?, member_of = ? WHERE id = ?',
        [...accessValues(access), person.id]
      );
    }

    const after = await ownGroup(deps, id);

    return { group: after, members: people };
  });

  for (const person of members) {
    await deps.people.accessChanged(person);
  }

  return group;
};

/**
 * Deletes a group nobody is in. Taking people out of it one by one is on
 * purpose: they would lose rights without a word.
 *
 * @param {ServiceDeps} deps - The store and transactor
 * @param {string} id - The group's id
 * @returns {Promise<Group>} What was deleted
 */
const remove = (deps, id) =>
  deps.tx.run(async () => {
    await lockPeople(deps);

    const group = await ownGroup(deps, id);
    const members = await membersOf(deps, id);

    if (members.length > 0) {
      const names = members.map(({ name }) => name).join(', ');

      throw conflict(`${group.name} is in use: take ${names} out of it first`);
    }

    await deps.store.run('DELETE FROM access_groups WHERE id = ?', [id]);

    return group;
  });

/**
 * Groups are names for what people may do. A person's memberships say where.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {{ people: PeopleService }} services - Who is told of a change
 * @returns {BoundOperations<{ list: typeof list, create: typeof create, update: typeof update, remove: typeof remove }>} The group operations bound to these dependencies.
 */
export const createGroupsService = (deps, { people }) =>
  bindOperations({ ...deps, people }, { list, create, update, remove });
