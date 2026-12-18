import { z } from 'zod';

import { PLATFORMS } from '#config/constants.mjs';
import { ID_PREFIX } from '#core/constants.mjs';
import { conflict, forbidden, invalid, notFound } from '#core/errors.mjs';
import { newId, newShortCode } from '#core/ids.mjs';

import {
  LINK_CODE_LENGTH,
  LINK_CODE_TTL_MS,
  MAX_PERSON_ALIASES,
  PERSON_DESCRIPTION_MAX,
  PERSON_ROLES,
} from './constants.mjs';
import {
  assertAliasesFree,
  assertOwnerLeft,
  assertProjectsKnown,
  keepingOwnerAccess,
  lockPeople,
  nameKey,
  projectRef,
} from './people-checks.mjs';
import {
  describePermissions,
  effectivePermissions,
  may,
  permissionsSchema,
} from './permissions.mjs';
import {
  bindOperations,
  forUpdate,
  fromFlag,
  fromJson,
  parseInput,
  toFlag,
  toJson,
} from './utils.mjs';
import { removeAccessOf } from './web-credentials.mjs';

/** @import { Row } from '#store/types.d.ts' */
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
  roles: roleList.default(['member']),
  aliases: aliasList.default([]),
  description: description.default(''),
  permissions: permissionsSchema.nullable().default(null),
  identities: z.partialRecord(z.enum(PLATFORMS), identityList).default({}),
  preferDm: z.boolean().default(false),
});

export const updateSchema = z.strictObject({
  name: personName.optional(),
  roles: roleList.optional(),
  aliases: aliasList.optional(),
  description: description.optional(),
  permissions: permissionsSchema.nullable().optional(),
  identities: z.partialRecord(z.enum(PLATFORMS), identityList).optional(),
  preferDm: z.boolean().optional(),
});

/**
 * One line of what a person may do.
 *
 * @param {Person} person - The person
 * @returns {string} Their permissions in words
 */
const describePermissionsOf = person =>
  describePermissions(effectivePermissions(person));

/**
 * Maps a `people` row.
 *
 * @param {Row} row - The row
 * @returns {Person} The person
 */
const toPerson = row => ({
  id: row.id,
  name: row.name,
  roles: fromJson(row.roles, []),
  aliases: fromJson(row.aliases, []),
  description: row.description ?? '',
  permissions: fromJson(row.permissions, null),
  identities: fromJson(row.identities, {}),
  preferDm: fromFlag(row.prefer_dm),
  createdAt: Number(row.created_at),
});

/**
 * Writes an id the way the platform reports senders: WhatsApp gives bare
 * digits, so `+49 151 1234` is stored as `491511234` and matches.
 *
 * @param {string} platform - The chat platform
 * @param {string} id - The id as typed
 * @returns {string} The id as stored
 */
const normalizeId = (platform, id) =>
  platform === 'whatsapp' && /^\+?[\d\s().-]+$/.test(id)
    ? id.replaceAll(/\D/g, '')
    : id;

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
 * @param {{ lock?: boolean }} [options] - Lock the row, inside a transaction
 * that rewrites it from what it read
 * @returns {Promise<Person>} The person
 */
const get = async (deps, idOrName, options = {}) => {
  const { store } = deps;
  const lock = options.lock ? forUpdate(store) : '';
  let row = await store.get(
    `SELECT * FROM people WHERE id = ? OR name = ?${lock}`,
    [idOrName, idOrName]
  );

  if (!row) {
    const id = await idByAlias(deps, idOrName);

    if (id) {
      row = await store.get(`SELECT * FROM people WHERE id = ?${lock}`, [id]);
    }
  }

  if (!row) {
    throw notFound(`person ${idOrName} not found`);
  }

  return toPerson(row);
};

/**
 * Lists everyone, by name.
 *
 * @param {ServiceDeps} deps - The store
 * @returns {Promise<Person[]>} The people
 */
const list = async ({ store }) => {
  const rows = await store.all('SELECT * FROM people ORDER BY name');

  return rows.map(toPerson);
};

/**
 * Rejects a name another person already has.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} name - The name to claim
 * @returns {Promise<void>}
 */
const assertNameFree = async ({ store }, name) => {
  const existing = await store.get('SELECT id FROM people WHERE name = ?', [
    name,
  ]);

  if (existing) {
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
const assertIdentitiesFree = async ({ store }, identities, selfId) => {
  const rows = await store.all('SELECT * FROM people');
  const others = rows.map(toPerson).filter(person => person.id !== selfId);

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

/**
 * Adds a person with unique name and identities, inside one transaction.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {z.input<typeof createSchema>} input - Name, roles, aliases,
 * description, permissions, identities and chat preference
 * @returns {Promise<Person>} The person
 */
const create = async (deps, input) => {
  const data = parseInput(createSchema, input, 'person');
  const id = newId(ID_PREFIX.person);

  await deps.tx.run(async () => {
    await lockPeople(deps);
    await assertNameFree(deps, data.name);

    const identities = dedupe(data.identities);
    const aliases = uniqueAliases(data.aliases);

    await assertAliasesFree(deps, [data.name, ...aliases], null);
    await assertProjectsKnown(deps, data.permissions);
    await assertIdentitiesFree(deps, identities, null);
    await deps.store.run(
      `INSERT INTO people (id, name, roles, aliases, description, permissions, identities, prefer_dm, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        data.name,
        toJson([...new Set(data.roles)]),
        toJson(aliases),
        data.description,
        data.permissions ? toJson(data.permissions) : null,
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
 * @returns {Promise<void>}
 */
const writeUpdate = async (deps, person, data) => {
  if (data.name !== undefined && data.name !== person.name) {
    await assertNameFree(deps, data.name);
  }

  if (data.identities !== undefined) {
    await assertIdentitiesFree(deps, dedupe(data.identities), person.id);
  }

  const name = data.name ?? person.name;
  const aliases = uniqueAliases(data.aliases ?? person.aliases);
  const permissions =
    data.permissions === undefined ? person.permissions : data.permissions;

  await assertAliasesFree(deps, [name, ...aliases], person.id, [
    person.name,
    ...person.aliases,
  ]);

  if (data.permissions !== undefined) {
    await assertProjectsKnown(deps, permissions, person.permissions);
  }

  await deps.store.run(
    `UPDATE people SET name = ?, roles = ?, aliases = ?, description = ?, permissions = ?, identities = ?,
         prefer_dm = ? WHERE id = ?`,
    [
      name,
      toJson(data.roles ? [...new Set(data.roles)] : person.roles),
      toJson(aliases),
      data.description ?? person.description,
      permissions ? toJson(permissions) : null,
      toJson(data.identities ? dedupe(data.identities) : person.identities),
      toFlag(data.preferDm ?? person.preferDm),
      person.id,
    ]
  );
};

/**
 * Changes a person. `identities` and `aliases` replace the whole list; `link`
 * and `unlink` change single identities. `permissions: null` gives the person
 * back what their roles give. The last owner keeps the role; with
 * `keepLastPasskey`, so does the last owner holding a passkey.
 *
 * @param {ServiceDeps} deps - The store and transactor
 * @param {string} idOrName - The person's id or name
 * @param {z.input<typeof updateSchema>} patch - The fields to change
 * @param {{ keepLastPasskey?: boolean }} [options] - Refuse to leave no owner
 * who can sign in to the dashboard
 * @returns {Promise<Person>} The updated person
 */
const update = async (deps, idOrName, patch, options = {}) => {
  const data = parseInput(updateSchema, patch, 'person update');
  const id = await deps.tx.run(async () => {
    await lockPeople(deps);
    const person = await get(deps, idOrName, { lock: true });

    await assertOwnerLeft(deps, person, data.roles ?? person.roles);

    const guarded =
      options.keepLastPasskey && data.roles
        ? `changing ${person.name}'s roles`
        : null;

    await keepingOwnerAccess(deps, guarded, () =>
      writeUpdate(deps, person, data)
    );

    return person.id;
  });

  return get(deps, id);
};

/**
 * Removes a person, looked up by id or name, with their passkeys, the
 * sessions those started and their open invites: whoever is gone from People
 * can no longer sign in. The last owner stays; with `keepLastPasskey`, so
 * does whoever holds every passkey left, or the owners' last ones.
 *
 * @param {ServiceDeps} deps - The store and transactor
 * @param {string} idOrName - The person's id or name
 * @param {{ keepLastPasskey?: boolean }} [options] - Refuse to remove the
 * last passkeys
 * @returns {Promise<{ person: Person, passkeys: number }>} Who was removed,
 * and how many passkeys went with them
 */
const remove = (deps, idOrName, options = {}) =>
  deps.tx.run(async () => {
    await lockPeople(deps);

    const person = await get(deps, idOrName, { lock: true });

    await assertOwnerLeft(deps, person, []);

    const guarded = options.keepLastPasskey ? `removing ${person.name}` : null;
    const passkeys = await keepingOwnerAccess(deps, guarded, () =>
      removeAccessOf(deps, person, { keepLast: options.keepLastPasskey })
    );

    await deps.store.run('DELETE FROM people WHERE id = ?', [person.id]);

    return { person, passkeys };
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
 * @param {string} idOrName - The person's id or name
 * @param {Platform} platform - The chat platform
 * @param {string} platformUserId - The id to unlink
 * @returns {Promise<Person>} The updated person
 */
const unlink = (deps, idOrName, platform, platformUserId) =>
  deps.tx.run(async () => {
    const person = await get(deps, idOrName, { lock: true });
    const unwanted = normalizeId(platform, platformUserId);

    // A number stored before numbers were normalized is compared normalized
    // too, or unlinking it would report success and keep it trusted.
    await writeIdentities(deps, person.id, {
      ...person.identities,
      [platform]: (person.identities[platform] ?? []).filter(
        id => normalizeId(platform, id) !== unwanted
      ),
    });

    return get(deps, person.id);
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
      `${person.name} may not ${action}${where} (allowed: ${describePermissionsOf(person)})`
    );
  }

  return person;
};

/**
 * Issues a one-time code a person sends as `/link <code>` from a chat
 * platform to prove that identity is theirs.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {string} idOrName - The person's id or name
 * @param {{ ttlMs?: number }} [options] - How long the code stays valid
 * @returns {Promise<{ code: string, expiresAt: number, personId: string }>}
 * The code
 */
const createLinkCode = async (deps, idOrName, options = {}) => {
  const { store, clock } = deps;
  const person = await get(deps, idOrName);
  const code = newShortCode(LINK_CODE_LENGTH);
  const expiresAt = clock.now() + (options.ttlMs ?? LINK_CODE_TTL_MS);

  await store.run('DELETE FROM link_codes WHERE expires_at < ?', [clock.now()]);
  await store.run(
    'INSERT INTO link_codes (code, person_id, expires_at) VALUES (?, ?, ?)',
    [code, person.id, expiresAt]
  );

  return { code, expiresAt, personId: person.id };
};

/**
 * Consumes a link code and links the identity it was sent from.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {string} code - The code, in any case
 * @param {Platform} platform - The chat platform it was sent from
 * @param {string} platformUserId - The sender's id on that platform
 * @returns {Promise<Person | null>} The person, or null for an unknown or
 * expired code
 */
const redeemLinkCode = (deps, code, platform, platformUserId) =>
  deps.tx.run(async () => {
    const row = await deps.store.get(
      'DELETE FROM link_codes WHERE code = ? RETURNING person_id, expires_at',
      [code.trim().toUpperCase()]
    );

    if (!row || Number(row.expires_at) < deps.clock.now()) {
      return null;
    }

    return link(deps, row.person_id, platform, platformUserId);
  });

/**
 * People are the humans Vespiary talks to, with roles and the chat
 * identities that prove who they are.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @returns The people service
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
    withRoles,
    authorize,
    createLinkCode,
    redeemLinkCode,
  });
