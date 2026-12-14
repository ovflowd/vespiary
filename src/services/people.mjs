import { z } from 'zod';

import { PLATFORMS } from '#config/constants.mjs';
import { ID_PREFIX } from '#core/constants.mjs';
import { conflict, invalid, notFound } from '#core/errors.mjs';
import { newId, newShortCode } from '#core/ids.mjs';

import {
  LINK_CODE_LENGTH,
  LINK_CODE_TTL_MS,
  PERSON_ROLES,
} from './constants.mjs';
import {
  bindOperations,
  forUpdate,
  fromFlag,
  fromJson,
  parseInput,
  toFlag,
  toJson,
} from './utils.mjs';

/** @import { Row } from '#store/types.d.ts' */
/**
 * @import {
 *   Identities,
 *   PeopleService,
 *   Person,
 *   PersonRole,
 *   Platform,
 *   ServiceDeps,
 * } from './types.d.ts'
 */

const platformId = z.string().trim().min(1).max(200);
const identityList = z.array(platformId).max(16);
const roleList = z.array(z.enum(PERSON_ROLES)).min(1).max(4);

const createSchema = z.strictObject({
  name: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(
      /^[\p{L}\p{N}][\p{L}\p{N} ._'-]*$/u,
      "letters, digits, spaces, . _ ' - only"
    ),
  roles: roleList.default(['member']),
  identities: z.partialRecord(z.enum(PLATFORMS), identityList).default({}),
  preferDm: z.boolean().default(false),
});

const updateSchema = z.strictObject({
  name: createSchema.shape.name.optional(),
  roles: roleList.optional(),
  identities: z.partialRecord(z.enum(PLATFORMS), identityList).optional(),
  preferDm: z.boolean().optional(),
});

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
  identities: fromJson(row.identities, {}),
  preferDm: fromFlag(row.prefer_dm),
  createdAt: Number(row.created_at),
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
      .map(([platform, ids]) => [platform, [...new Set(ids)]])
      .filter(([, ids]) => ids.length > 0)
  );

/**
 * Reads a person by id or name.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} idOrName - The person's id or name
 * @param {{ lock?: boolean }} [options] - Lock the row, inside a transaction
 * that rewrites it from what it read
 * @returns {Promise<Person>} The person
 */
const get = async ({ store }, idOrName, options = {}) => {
  const lock = options.lock ? forUpdate(store) : '';
  const row = await store.get(
    `SELECT * FROM people WHERE id = ? OR name = ?${lock}`,
    [idOrName, idOrName]
  );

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
      const owner = others.find(person =>
        (person.identities[/** @type {Platform} */ (platform)] ?? []).includes(
          id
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
 * @param {z.input<typeof createSchema>} input - Name, roles, identities and
 * chat preference
 * @returns {Promise<Person>} The person
 */
const create = async (deps, input) => {
  const data = parseInput(createSchema, input, 'person');
  const id = newId(ID_PREFIX.person);

  await deps.tx.run(async () => {
    await assertNameFree(deps, data.name);

    const identities = dedupe(data.identities);

    await assertIdentitiesFree(deps, identities, null);
    await deps.store.run(
      'INSERT INTO people (id, name, roles, identities, prefer_dm, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      [
        id,
        data.name,
        toJson([...new Set(data.roles)]),
        toJson(identities),
        toFlag(data.preferDm),
        deps.clock.now(),
      ]
    );
  });

  return get(deps, id);
};

/**
 * Changes a person. `identities` replaces the whole map; `link` and `unlink`
 * change single identities.
 *
 * @param {ServiceDeps} deps - The store and transactor
 * @param {string} idOrName - The person's id or name
 * @param {z.input<typeof updateSchema>} patch - The fields to change
 * @returns {Promise<Person>} The updated person
 */
const update = async (deps, idOrName, patch) => {
  const data = parseInput(updateSchema, patch, 'person update');
  const id = await deps.tx.run(async () => {
    const person = await get(deps, idOrName, { lock: true });

    if (data.name !== undefined && data.name !== person.name) {
      await assertNameFree(deps, data.name);
    }

    if (data.identities !== undefined) {
      await assertIdentitiesFree(deps, dedupe(data.identities), person.id);
    }

    await deps.store.run(
      'UPDATE people SET name = ?, roles = ?, identities = ?, prefer_dm = ? WHERE id = ?',
      [
        data.name ?? person.name,
        toJson(data.roles ? [...new Set(data.roles)] : person.roles),
        toJson(data.identities ? dedupe(data.identities) : person.identities),
        toFlag(data.preferDm ?? person.preferDm),
        person.id,
      ]
    );

    return person.id;
  });

  return get(deps, id);
};

/**
 * Removes a person, looked up by id or name.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} idOrName - The person's id or name
 * @returns {Promise<void>}
 */
const remove = async (deps, idOrName) => {
  const person = await get(deps, idOrName);

  await deps.store.run('DELETE FROM people WHERE id = ?', [person.id]);
};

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

  const id = parseInput(platformId, platformUserId, 'platform id');

  return deps.tx.run(async () => {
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

    await writeIdentities(deps, person.id, {
      ...person.identities,
      [platform]: (person.identities[platform] ?? []).filter(
        id => id !== platformUserId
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
  const person = everyone.find(candidate =>
    (candidate.identities[platform] ?? []).includes(platformUserId)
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
    createLinkCode,
    redeemLinkCode,
  });
