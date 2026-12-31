import { z } from 'zod';

import { grantsOf } from '#access/groups.mjs';
import { PLATFORMS } from '#config/constants.mjs';
import { ID_PREFIX } from '#core/constants.mjs';
import { conflict, forbidden, invalid, notFound } from '#core/errors.mjs';
import { newId } from '#core/ids.mjs';
import { bindOperations } from '#core/operations.mjs';
import { parseInput } from '#core/validation.mjs';
import { fromJson, toFlag, toJson } from '#store/columns.mjs';
import { forUpdate } from '#store/sql.mjs';

import {
  MAX_PERSON_ALIASES,
  PERSON_DESCRIPTION_MAX,
  PERSON_ROLES,
} from './constants.mjs';
import { forgetGitOf } from './git-personal.mjs';
import { learnIdentityName, normalizeId } from './identity-names.mjs';
import { endAuthority } from './landing-revisions.mjs';
import { accessValues, membershipList, nextAccess } from './memberships.mjs';
import {
  assertAliasesFree,
  assertOwnerLeft,
  keepingOwnerAccess,
  lockPeople,
  nameKey,
  projectRef,
} from './people-checks.mjs';
import { toPeople, withAccess } from './people-read.mjs';
import { describeRights, may, permissionsSchema } from './permissions.mjs';
import {
  accountAvailable,
  endLinkCodes,
  forgetRemoved,
  linkCodes,
} from './private-chats.mjs';
import { revokeOwnedBy } from './tokens.mjs';
import { removeAccessOf } from './web-credentials.mjs';

/** @import { GitGone } from './git-personal.mjs' */
/** @import { AccessColumns } from './memberships.mjs' */
/**
 * @import {
 *   Identities,
 *   PeopleService,
 *   Person,
 *   PersonAction,
 *   PersonRole,
 *   Platform,
 *   ServiceDeps,
 * } from './types.d.ts'
 */
/** @import { BoundOperations } from './types.d.ts' */

/**
 * What must hold of a change: told the person before and after it, and the
 * fields it sets, it throws to refuse.
 *
 * @typedef {(before: Person, after: Person, changes: Record<string, unknown>) => Promise<void> | void} PersonCheck
 */
/**
 * The same of adding somebody: told the person and the fields they are added
 * with.
 *
 * @typedef {(person: Person, fields: Record<string, unknown>) => Promise<void> | void} NewcomerCheck
 */
/**
 * The same of removing somebody: told the person as they are.
 *
 * @typedef {(person: Person) => Promise<void> | void} RemovalCheck
 */

const platformId = z.string().trim().min(1).max(200);
const identityList = z.array(platformId).max(16);
const roleList = z.array(z.enum(PERSON_ROLES)).min(1).max(4);

const personName = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(
    /^[\p{L}\p{N}][\p{L}\p{N} ._'-]*$/u,
    "letters, digits, spaces, . _ ' - only"
  );
const aliasList = z.array(personName).max(MAX_PERSON_ALIASES);
const description = z.string().trim().max(PERSON_DESCRIPTION_MAX);

export const createSchema = z.strictObject({
  name: personName,
  roles: roleList.optional(),
  groups: membershipList.optional(),
  aliases: aliasList.default([]),
  description: description.default(''),
  permissions: permissionsSchema.nullable().default(null),
  identities: z.partialRecord(z.enum(PLATFORMS), identityList).default({}),
  preferDm: z.boolean().default(false),
});

export const updateSchema = z.strictObject({
  name: personName.optional(),
  roles: roleList.optional(),
  groups: membershipList.optional(),
  aliases: aliasList.optional(),
  description: description.optional(),
  permissions: permissionsSchema.nullable().optional(),
  identities: z.partialRecord(z.enum(PLATFORMS), identityList).optional(),
  preferDm: z.boolean().optional(),
});

/**
 * Drops repeated ids and platforms left without any.
 *
 * @param {Identities} identities - Chat ids by platform
 * @returns {Identities} The cleaned map
 */
const dedupe = identities =>
  Object.fromEntries(
    Object.entries(identities)
      .map(([platform, ids]) => [
        platform,
        [...new Set(ids.map(id => normalizeId(platform, id)))],
      ])
      .filter(([, ids]) => ids.length > 0)
  );

/**
 * Finds the id of the person a name or alias (any case) belongs to.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} name - The name or alias
 * @returns {Promise<string | null>} The person's id, or null
 */
const idByAlias = async ({ store }, name) => {
  const rows = await store.all('SELECT id, name, aliases FROM people');
  const key = nameKey(name);
  const row = rows.find(
    candidate =>
      nameKey(candidate.name) === key ||
      fromJson(candidate.aliases, []).some(
        (/** @type {string} */ alias) => nameKey(alias) === key
      )
  );

  return row ? row.id : null;
};

/**
 * Reads a person by id, name or alias. The exact id or name wins; an alias
 * or a name in another case is looked up after.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} idOrName - The person's id, name or alias
 * @param {{ lock?: boolean, idOnly?: boolean }} [options] - Lock the row, inside a transaction
 * that rewrites it from what it read
 * @returns {Promise<Person>} The person
 */
const get = async (deps, idOrName, options = {}) => {
  const { store } = deps;
  const lock = options.lock ? forUpdate(store) : '';
  let row = await store.get(
    options.idOnly
      ? `SELECT * FROM people WHERE id = ?${lock}`
      : `SELECT * FROM people WHERE id = ? OR name = ? ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END LIMIT 1${lock}`,
    options.idOnly ? [idOrName] : [idOrName, idOrName, idOrName]
  );

  if (!row && !options.idOnly) {
    const id = await idByAlias(deps, idOrName);

    if (id) {
      row = await store.get(`SELECT * FROM people WHERE id = ?${lock}`, [id]);
    }
  }

  const [person] = await toPeople(store, row ? [row] : []);

  if (!person) {
    throw notFound(`person ${idOrName} not found`);
  }

  return person;
};

/**
 * Lists everyone, by name.
 *
 * @param {ServiceDeps} deps - The store
 * @returns {Promise<Person[]>} The people
 */
const list = async ({ store }) => {
  const rows = await store.all('SELECT * FROM people ORDER BY name');

  return toPeople(store, rows);
};

/**
 * Rejects a name another person already has.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} name - The name to claim
 * @returns {Promise<void>}
 */
const assertNameFree = async ({ store }, name) => {
  const row = await store.get('SELECT id FROM people WHERE name = ?', [name]);

  if (row) {
    throw conflict(`person ${name} already exists`);
  }
};

/**
 * Drops repeated aliases.
 *
 * @param {string[]} aliases - The aliases
 * @returns {string[]} Each once, in order
 */
const uniqueAliases = aliases => [...new Set(aliases)];

/**
 * Rejects identities already linked to someone else: an identity must map
 * to exactly one person.
 *
 * @param {ServiceDeps} deps - The store
 * @param {Identities} identities - The identities to claim
 * @param {string | null} selfId - The person claiming them, if they exist
 * @returns {Promise<void>}
 */
const assertIdentitiesFree = async (deps, identities, selfId) => {
  const everyone = await list(deps);
  const others = everyone.filter(person => person.id !== selfId);

  for (const [platform, ids] of Object.entries(identities)) {
    for (const id of ids ?? []) {
      const wanted = normalizeId(platform, id);
      // Ids stored before numbers were normalized are compared normalized too,
      // or one number could end up linked to two people.
      const owner = others.find(person =>
        (person.identities[/** @type {Platform} */ (platform)] ?? []).some(
          stored => normalizeId(platform, stored) === wanted
        )
      );

      if (owner) {
        throw conflict(
          `${platform} identity ${id} already belongs to ${owner.name}`
        );
      }
      if (platform === 'whatsapp' && /^[1-9]\d*@lid$/.test(wanted)) {
        const available = await accountAvailable(deps, wanted, selfId);
        if (!available) {
          throw conflict('This WhatsApp account is linked to someone else');
        }
      }
    }
  }
};

/**
 * Stores a person's identities.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} id - The person's id
 * @param {Identities} identities - The new identities
 * @returns {Promise<void>}
 */
const writeIdentities = async ({ store }, id, identities) => {
  await store.run('UPDATE people SET identities = ? WHERE id = ?', [
    toJson(dedupe(identities)),
    id,
  ]);
};

/** Whom a new person starts as: a member, unless something else is given. */
const NEWCOMER = /** @type {Person} */ ({
  roles: ['member'],
  permissions: null,
  groups: [...grantsOf({ roles: ['member'] })],
});

/**
 * Adds a person with unique name and identities, inside one transaction.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {z.input<typeof createSchema>} input - Name, roles or groups (a
 * member unless given), aliases, description, permissions, identities and
 * chat preference
 * @param {{ check?: NewcomerCheck }} [options] - What must hold of the person,
 * checked before anything is written
 * @returns {Promise<Person>} The person
 */
const create = async (deps, input, options = {}) => {
  const data = parseInput(createSchema, input, 'person');
  const id = newId(ID_PREFIX.person);

  await deps.tx.run(async () => {
    await lockPeople(deps);
    await assertNameFree(deps, data.name);

    const identities = dedupe(data.identities);
    const aliases = uniqueAliases(data.aliases);

    await assertAliasesFree(deps, [data.name, ...aliases], null);
    const access = await nextAccess(deps, NEWCOMER, data);
    await assertIdentitiesFree(deps, identities, null);

    const added = { ...NEWCOMER, id, name: data.name, identities };
    const person = await withAccess(deps.store, added, access);

    await options.check?.(person, data);
    await deps.store.run(
      `INSERT INTO people (id, name, roles, permissions, member_of, aliases, description, identities, prefer_dm, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        data.name,
        ...accessValues(access),
        toJson(aliases),
        data.description,
        toJson(identities),
        toFlag(data.preferDm),
        deps.clock.now(),
      ]
    );
  });

  return get(deps, id);
};

/**
 * Writes a person's changes, inside `update`'s transaction.
 *
 * @param {ServiceDeps} deps - The store
 * @param {Person} person - The person as they are
 * @param {z.output<typeof updateSchema>} data - The fields to change
 * @param {AccessColumns} access - What they may do from now on
 * @returns {Promise<void>}
 */
const writeUpdate = async (deps, person, data, access) => {
  if (data.name !== undefined && data.name !== person.name) {
    await assertNameFree(deps, data.name);
  }

  if (data.identities !== undefined) {
    await assertIdentitiesFree(deps, dedupe(data.identities), person.id);
    await forgetRemoved(deps, person, data.identities);
  }

  const name = data.name ?? person.name;
  const aliases = uniqueAliases(data.aliases ?? person.aliases);

  await assertAliasesFree(deps, [name, ...aliases], person.id, [
    person.name,
    ...person.aliases,
  ]);

  await deps.store.run(
    `UPDATE people SET name = ?, roles = ?, permissions = ?, member_of = ?, aliases = ?, description = ?, identities = ?,
         prefer_dm = ? WHERE id = ?`,
    [
      name,
      ...accessValues(access),
      toJson(aliases),
      data.description ?? person.description,
      toJson(data.identities ? dedupe(data.identities) : person.identities),
      toFlag(data.preferDm ?? person.preferDm),
      person.id,
    ]
  );
};

/**
 * Changes a person. `identities`, `aliases` and `groups` replace the whole
 * list; `link` and `unlink` change single identities. `permissions: null`
 * gives the person back what their roles or groups give. Whoever stops being
 * an owner loses their tokens with everything an owner can do, and the ones
 * with a role that they made; every open link code ends. The last owner keeps the role; with
 * `keepLastPasskey`, so does the last owner holding a passkey.
 *
 * @param {ServiceDeps} deps - The store and transactor
 * @param {string} idOrName - The person's id or name
 * @param {z.input<typeof updateSchema>} patch - The fields to change
 * @param {{ keepLastPasskey?: boolean, check?: PersonCheck }} [options] - Refuse
 * to leave no owner who can sign in to the dashboard, and what must hold of
 * the change, checked before anything is written
 * @returns {Promise<Person>} The updated person
 */
const update = async (deps, idOrName, patch, options = {}) => {
  const data = parseInput(updateSchema, patch, 'person update');
  const id = await deps.tx.run(async () => {
    await lockPeople(deps);
    const person = await get(deps, idOrName, { lock: true });
    const access = await nextAccess(deps, person, data);

    const identities = data.identities
      ? dedupe(data.identities)
      : person.identities;
    const after = await withAccess(
      deps.store,
      { ...person, identities },
      access
    );

    await options.check?.(person, after, data);
    await assertOwnerLeft(deps, person, access.roles);

    const guarded =
      options.keepLastPasskey && (data.roles || data.groups)
        ? `changing ${person.name}'s roles`
        : null;

    await keepingOwnerAccess(deps, guarded, () =>
      writeUpdate(deps, person, data, access)
    );

    if (person.roles.includes('owner') && !access.roles.includes('owner')) {
      await endAuthority(deps, person.id);
      await endLinkCodes(deps);
      await revokeOwnedBy(deps, person.id);
    }

    return person.id;
  });

  return get(deps, id);
};

/**
 * Removes a person, looked up by id or name, with their passkeys, the
 * sessions those started, their open invites, their own Git accounts and their
 * API tokens; removing an owner ends every open link code too: whoever is gone from People can no longer sign in. The last owner
 * stays; with `keepLastPasskey`, so does whoever holds every passkey left, or
 * the owners' last ones.
 *
 * @param {ServiceDeps} deps - The store and transactor
 * @param {string} personId - The person's id
 * @param {{ keepLastPasskey?: boolean, check?: RemovalCheck }} [options] - To
 * refuse removing the last passkeys, and what must hold of the person, checked
 * before anything is written
 * @returns {Promise<{ person: Person, passkeys: number, tokens: number, git: GitGone }>}
 * Who was removed, how many passkeys and API tokens went with them, and what
 * went of their Git accounts
 */
const remove = (deps, personId, options = {}) =>
  deps.tx.run(async () => {
    await lockPeople(deps);

    const person = await get(deps, personId, { lock: true, idOnly: true });

    await options.check?.(person);
    await assertOwnerLeft(deps, person, []);

    const guarded = options.keepLastPasskey ? `removing ${person.name}` : null;
    const passkeys = await keepingOwnerAccess(deps, guarded, () =>
      removeAccessOf(deps, person, { keepLast: options.keepLastPasskey })
    );

    await forgetRemoved(deps, person, {});
    const git = await forgetGitOf(deps, person.id);
    await endAuthority(deps, person.id);

    if (person.roles.includes('owner')) {
      await endLinkCodes(deps);
    }

    await deps.store.run('DELETE FROM people WHERE id = ?', [person.id]);

    const tokens = await revokeOwnedBy(deps, person.id, { gone: true });

    return { person, passkeys, tokens, git };
  });

/**
 * Links a chat identity to a person.
 *
 * @param {ServiceDeps} deps - The store and transactor
 * @param {string} idOrName - The person's id or name
 * @param {Platform} platform - The chat platform
 * @param {string} platformUserId - The person's id on that platform
 * @returns {Promise<Person>} The updated person
 */
const link = async (deps, idOrName, platform, platformUserId) => {
  if (!PLATFORMS.includes(platform)) {
    throw invalid(`unknown platform ${platform}`);
  }

  const id = normalizeId(
    platform,
    parseInput(platformId, platformUserId, 'platform id')
  );

  return deps.tx.run(async () => {
    await lockPeople(deps);
    const person = await get(deps, idOrName, { lock: true });

    await assertIdentitiesFree(deps, { [platform]: [id] }, person.id);
    await writeIdentities(deps, person.id, {
      ...person.identities,
      [platform]: [...(person.identities[platform] ?? []), id],
    });

    return get(deps, person.id);
  });
};

/**
 * Unlinks a chat identity from a person.
 *
 * @param {ServiceDeps} deps - The store and transactor
 * @param {string} personId - The person's id
 * @param {Platform} platform - The chat platform
 * @param {string} platformUserId - The id to unlink
 * @returns {Promise<Person>} The updated person
 */
const unlink = (deps, personId, platform, platformUserId) =>
  deps.tx.run(async () => {
    await lockPeople(deps);
    const person = await get(deps, personId, { lock: true, idOnly: true });
    const unwanted = normalizeId(platform, platformUserId);

    // A number stored before numbers were normalized is compared normalized
    // too, or unlinking it would report success and keep it trusted.
    const next = {
      ...person.identities,
      [platform]: (person.identities[platform] ?? []).filter(
        id => normalizeId(platform, id) !== unwanted
      ),
    };
    await forgetRemoved(deps, person, next);
    await writeIdentities(deps, person.id, next);

    return get(deps, person.id, { idOnly: true });
  });

/**
 * Finds who a chat identity belongs to.
 *
 * @param {ServiceDeps} deps - The store
 * @param {Platform} platform - The chat platform
 * @param {string} platformUserId - The id on that platform
 * @returns {Promise<Person | null>} The person, or null
 */
const findByIdentity = async (deps, platform, platformUserId) => {
  const everyone = await list(deps);
  const wanted = normalizeId(platform, platformUserId);
  // Ids stored before numbers were normalized still match.
  const person = everyone.find(candidate =>
    (candidate.identities[platform] ?? []).some(
      id => normalizeId(platform, id) === wanted
    )
  );

  return person ?? null;
};

/**
 * People holding any of the given roles.
 *
 * @param {ServiceDeps} deps - The store
 * @param {PersonRole[]} roles - The roles
 * @returns {Promise<Person[]>} The people, by name
 */
const withRoles = async (deps, roles) => {
  const everyone = await list(deps);

  return everyone.filter(person =>
    person.roles.some(role => roles.includes(role))
  );
};

/**
 * Checks that a person may take an action, on the server and whatever any
 * prompt says: the orchestrator calls it before queueing work a chat message
 * asked for.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} idOrName - The person's id, name or alias
 * @param {PersonAction} action - What they want
 * @param {{ project?: string }} [scope] - The project it is about, by id or
 * name
 * @returns {Promise<Person>} The person
 * @throws {VespiaryError} E_FORBIDDEN when they may not
 */
const authorize = async (deps, idOrName, action, scope = {}) => {
  const person = await get(deps, idOrName);
  const project = await projectRef(deps, scope.project);

  if (!may(person, action, { project })) {
    const where = project ? ` in ${project.name}` : '';

    throw forbidden(
      `${person.name} may not ${action}${where} (allowed: ${describeRights(person)})`
    );
  }

  return person;
};

/**
 * People are the humans Vespiary talks to, with roles and the chat
 * identities that prove who they are.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @returns {BoundOperations<{ get: typeof get, list: typeof list, create:
 * typeof create, update: typeof update, remove: typeof remove, link: typeof
 * link, unlink: typeof unlink, findByIdentity: typeof findByIdentity,
 * learnIdentityName: typeof learnIdentityName, withRoles: typeof withRoles,
 * authorize: typeof authorize } &
 * ReturnType<typeof linkCodes>>} The bound people operations
 */
export const createPeopleService = deps =>
  bindOperations(deps, {
    get,
    list,
    create,
    update,
    remove,
    link,
    unlink,
    findByIdentity,
    learnIdentityName,
    withRoles,
    authorize,
    ...linkCodes(get, link),
  });
