import { z } from "zod";

import { PLATFORMS } from "../config/settings.js";
import { conflict, invalid, notFound } from "../core/errors.js";
import { ID_PREFIX, newId, newShortCode } from "../core/ids.js";
import { forUpdate, fromFlag, fromJson, parseInput, toFlag, toJson } from "./shared.js";

/** @import { ServiceDeps } from './shared.js' */

export const PERSON_ROLES = /** @type {const} */ (["owner", "approver", "member", "observer"]);
/** Roles trusted to decide approvals and steer the queue from chat. */
export const TRUSTED_ROLES = /** @type {const} */ (["owner", "approver"]);
const LINK_CODE_TTL_MS = 15 * 60_000;

/** @typedef {typeof PLATFORMS[number]} Platform */
/** @typedef {typeof PERSON_ROLES[number]} PersonRole */

/**
 * @typedef {object} Person
 * @property {string} id
 * @property {string} name
 * @property {PersonRole[]} roles
 * @property {Partial<Record<Platform, string[]>>} identities
 * @property {boolean} preferDm
 * @property {number} createdAt
 */

const identitiesSchema = z
  .partialRecord(z.enum(PLATFORMS), z.array(z.string().trim().min(1).max(200)).max(16))
  .default({});

const createSchema = z.strictObject({
  name: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[\p{L}\p{N}][\p{L}\p{N} ._'-]*$/u, "letters, digits, spaces, . _ ' - only"),
  roles: z.array(z.enum(PERSON_ROLES)).min(1).max(4).default(["member"]),
  identities: identitiesSchema,
  preferDm: z.boolean().default(false),
});

const updateSchema = z.strictObject({
  name: createSchema.shape.name.optional(),
  roles: z.array(z.enum(PERSON_ROLES)).min(1).max(4).optional(),
  identities: z.partialRecord(z.enum(PLATFORMS), z.array(z.string().trim().min(1).max(200)).max(16)).optional(),
  preferDm: z.boolean().optional(),
});

/**
 * @param {any} row
 * @returns {Person}
 */
function toPerson(row) {
  return {
    id: row.id,
    name: row.name,
    roles: fromJson(row.roles, []),
    identities: fromJson(row.identities, {}),
    preferDm: fromFlag(row.prefer_dm),
    createdAt: Number(row.created_at),
  };
}

/**
 * @param {Partial<Record<Platform, string[]>>} identities
 */
const dedupe = (identities) =>
  Object.fromEntries(
    Object.entries(identities)
      .map(([platform, ids]) => [platform, [...new Set(ids)]])
      .filter(([, ids]) => ids.length > 0),
  );

/**
 * People are the humans Vespiary talks to, with roles and the chat identities that prove who they are.
 * @param {ServiceDeps} deps
 */
export function createPeopleService({ store, tx, clock }) {
  /**
   * @param {string} idOrName
   * @param {{ lock?: boolean }} [options]  inside a transaction that rewrites the row from what it read
   * @returns {Promise<Person>}
   */
  const get = async (idOrName, options = {}) => {
    const lock = options.lock ? forUpdate(store) : "";
    const row = await store.get(`SELECT * FROM people WHERE id = ? OR name = ?${lock}`, [idOrName, idOrName]);
    if (!row) throw notFound(`person ${idOrName} not found`);
    return toPerson(row);
  };

  /**
   * Rejects identities already linked to someone else: an identity must map to exactly one person.
   * @param {Partial<Record<Platform, string[]>>} identities
   * @param {string | null} selfId
   */
  const assertIdentitiesFree = async (identities, selfId) => {
    const rows = await store.all("SELECT * FROM people");
    const everyone = rows.map(toPerson);
    for (const [platform, ids] of Object.entries(identities)) {
      for (const platformId of ids ?? []) {
        const owner = everyone.find(
          (person) =>
            person.id !== selfId && (person.identities[/** @type {Platform} */ (platform)] ?? []).includes(platformId),
        );
        if (owner) throw conflict(`${platform} identity ${platformId} already belongs to ${owner.name}`);
      }
    }
  };

  const service = {
    get,

    /** @returns {Promise<Person[]>} */
    async list() {
      const rows = await store.all("SELECT * FROM people ORDER BY name");
      return rows.map(toPerson);
    },

    /**
     * @param {z.input<typeof createSchema>} input
     * @returns {Promise<Person>}
     */
    async create(input) {
      const data = parseInput(createSchema, input, "person");
      const id = newId(ID_PREFIX.person);
      await tx.run(async () => {
        const existing = await store.get("SELECT id FROM people WHERE name = ?", [data.name]);
        if (existing) throw conflict(`person ${data.name} already exists`);
        const identities = dedupe(data.identities);
        await assertIdentitiesFree(identities, null);
        await store.run(
          "INSERT INTO people (id, name, roles, identities, prefer_dm, created_at) VALUES (?, ?, ?, ?, ?, ?)",
          [id, data.name, toJson([...new Set(data.roles)]), toJson(identities), toFlag(data.preferDm), clock.now()],
        );
      });
      return get(id);
    },

    /**
     * `identities` replaces the whole map; use `link`/`unlink` for single identities.
     * @param {string} idOrName
     * @param {z.input<typeof updateSchema>} patch
     * @returns {Promise<Person>}
     */
    async update(idOrName, patch) {
      const data = parseInput(updateSchema, patch, "person update");
      const id = await tx.run(async () => {
        const person = await get(idOrName, { lock: true });
        if (data.name !== undefined && data.name !== person.name) {
          const existing = await store.get("SELECT id FROM people WHERE name = ?", [data.name]);
          if (existing) throw conflict(`person ${data.name} already exists`);
        }
        const identities = data.identities === undefined ? person.identities : dedupe(data.identities);
        if (data.identities !== undefined) await assertIdentitiesFree(identities, person.id);
        await store.run("UPDATE people SET name = ?, roles = ?, identities = ?, prefer_dm = ? WHERE id = ?", [
          data.name ?? person.name,
          toJson(data.roles === undefined ? person.roles : [...new Set(data.roles)]),
          toJson(identities),
          toFlag(data.preferDm ?? person.preferDm),
          person.id,
        ]);
        return person.id;
      });
      return get(id);
    },

    /** @param {string} idOrName */
    async remove(idOrName) {
      const person = await get(idOrName);
      await store.run("DELETE FROM people WHERE id = ?", [person.id]);
    },

    /**
     * @param {string} idOrName
     * @param {Platform} platform
     * @param {string} platformId
     * @returns {Promise<Person>}
     */
    async link(idOrName, platform, platformId) {
      if (!PLATFORMS.includes(platform)) throw invalid(`unknown platform ${platform}`);
      const id = parseInput(z.string().trim().min(1).max(200), platformId, "platform id");
      return tx.run(async () => {
        const person = await get(idOrName, { lock: true });
        const identities = { ...person.identities, [platform]: [...(person.identities[platform] ?? []), id] };
        await assertIdentitiesFree({ [platform]: [id] }, person.id);
        await store.run("UPDATE people SET identities = ? WHERE id = ?", [toJson(dedupe(identities)), person.id]);
        return get(person.id);
      });
    },

    /**
     * @param {string} idOrName
     * @param {Platform} platform
     * @param {string} platformId
     * @returns {Promise<Person>}
     */
    async unlink(idOrName, platform, platformId) {
      return tx.run(async () => {
        const person = await get(idOrName, { lock: true });
        const identities = {
          ...person.identities,
          [platform]: (person.identities[platform] ?? []).filter((id) => id !== platformId),
        };
        await store.run("UPDATE people SET identities = ? WHERE id = ?", [toJson(dedupe(identities)), person.id]);
        return get(person.id);
      });
    },

    /**
     * @param {Platform} platform
     * @param {string} platformId
     * @returns {Promise<Person | null>}
     */
    async findByIdentity(platform, platformId) {
      const rows = await store.all("SELECT * FROM people");
      const person = rows
        .map(toPerson)
        .find((candidate) => (candidate.identities[platform] ?? []).includes(platformId));
      return person ?? null;
    },

    /**
     * @param {PersonRole[]} roles
     * @returns {Promise<Person[]>} people holding any of the roles
     */
    async withRoles(roles) {
      const everyone = await service.list();
      return everyone.filter((person) => person.roles.some((role) => roles.includes(role)));
    },

    /**
     * One-time code a person sends as `/link <code>` from a chat platform to prove that identity is theirs.
     * @param {string} idOrName
     * @param {{ ttlMs?: number }} [options]
     * @returns {Promise<{ code: string, expiresAt: number, personId: string }>}
     */
    async createLinkCode(idOrName, options = {}) {
      const person = await get(idOrName);
      const code = newShortCode(8);
      const expiresAt = clock.now() + (options.ttlMs ?? LINK_CODE_TTL_MS);
      await store.run("DELETE FROM link_codes WHERE expires_at < ?", [clock.now()]);
      await store.run("INSERT INTO link_codes (code, person_id, expires_at) VALUES (?, ?, ?)", [
        code,
        person.id,
        expiresAt,
      ]);
      return { code, expiresAt, personId: person.id };
    },

    /**
     * Consumes a link code and attaches the identity. Returns null for unknown or expired codes.
     * @param {string} code
     * @param {Platform} platform
     * @param {string} platformId
     * @returns {Promise<Person | null>}
     */
    async redeemLinkCode(code, platform, platformId) {
      const normalized = code.trim().toUpperCase();
      return tx.run(async () => {
        const row = await store.get("DELETE FROM link_codes WHERE code = ? RETURNING person_id, expires_at", [
          normalized,
        ]);
        if (!row || Number(row.expires_at) < clock.now()) return null;
        return service.link(row.person_id, platform, platformId);
      });
    },
  };
  return service;
}

/** @typedef {ReturnType<typeof createPeopleService>} PeopleService */
