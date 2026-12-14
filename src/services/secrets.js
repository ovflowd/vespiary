import { z } from "zod";

import { SECRET_REF } from "../config/settings.js";
import { notFound, VespiaryError } from "../core/errors.js";
import { ID_PREFIX, newId } from "../core/ids.js";
import { parseInput, toBuffer } from "./shared.js";

/** @import { ServiceDeps } from './shared.js' */

/**
 * @typedef {object} SecretMeta
 * @property {string} id
 * @property {string} ref          `secret:<id>`
 * @property {string} kind
 * @property {string} label
 * @property {true} set
 * @property {string} fingerprint  first 8 hex chars of sha256(plaintext)
 * @property {number} createdAt
 * @property {number} updatedAt
 */

const createSchema = z.strictObject({
  kind: z.string().min(1).max(64).default("generic"),
  label: z.string().max(200).default(""),
  value: z
    .string()
    .min(1)
    .max(64 * 1024),
});

/** @param {string} id */
export const secretRef = (id) => `secret:${id}`;

/**
 * @param {unknown} value
 * @returns {value is string}
 */
export const isSecretRef = (value) => typeof value === "string" && SECRET_REF.test(value);

/** @param {string} ref */
export const refToId = (ref) => ref.slice("secret:".length);

/**
 * Encrypted secret storage. Plaintext only leaves through `reveal`/`resolve`, which are for in-process use (executor,
 * messaging adapters); nothing that serves HTTP or MCP may return their result.
 * @param {ServiceDeps} deps
 */
export function createSecretsService({ store, secrets, clock }) {
  /**
   * @param {any} row
   * @returns {Buffer}
   */
  const decrypt = (row) =>
    secrets.open(
      { nonce: toBuffer(row.nonce), ciphertext: toBuffer(row.ciphertext), tag: toBuffer(row.tag) },
      `secret:${row.id}`,
    );

  /**
   * @param {any} row
   * @returns {SecretMeta}
   */
  const toMeta = (row) => ({
    id: row.id,
    ref: secretRef(row.id),
    kind: row.kind,
    label: row.label,
    set: true,
    fingerprint: secrets.fingerprint(decrypt(row)),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  });

  /** @param {string} id */
  const getRow = async (id) => {
    const row = await store.get("SELECT * FROM secrets WHERE id = ?", [id]);
    if (!row) throw notFound(`secret ${id} not found`);
    return row;
  };

  const service = {
    /**
     * @param {{ kind?: string, label?: string, value: string }} input
     * @returns {Promise<SecretMeta>}
     */
    async create(input) {
      const { kind, label, value } = parseInput(createSchema, input, "secret");
      const id = newId(ID_PREFIX.secret);
      const now = clock.now();
      const sealed = secrets.seal(value, `secret:${id}`);
      await store.run(
        "INSERT INTO secrets (id, kind, label, nonce, ciphertext, tag, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        [id, kind, label, sealed.nonce, sealed.ciphertext, sealed.tag, now, now],
      );
      return {
        id,
        ref: secretRef(id),
        kind,
        label,
        set: true,
        fingerprint: secrets.fingerprint(value),
        createdAt: now,
        updatedAt: now,
      };
    },

    /**
     * Stores a plaintext value and returns its ref, or passes an existing ref through after checking it exists.
     * @param {string} value
     * @param {{ kind?: string, label?: string }} [meta]
     * @returns {Promise<string>}
     */
    async toRef(value, meta = {}) {
      if (isSecretRef(value)) {
        await service.get(refToId(value));
        return value;
      }
      const created = await service.create({ ...meta, value });
      return created.ref;
    },

    /** @returns {Promise<SecretMeta[]>} */
    async list() {
      const rows = await store.all("SELECT * FROM secrets ORDER BY created_at ASC");
      return rows.map(toMeta);
    },

    /**
     * @param {string} id
     * @returns {Promise<SecretMeta>}
     */
    async get(id) {
      const row = await getRow(id);
      return toMeta(row);
    },

    /**
     * Replaces the value, keeping id and ref.
     * @param {string} id
     * @param {string} value
     * @returns {Promise<SecretMeta>}
     */
    async update(id, value) {
      const parsed = parseInput(
        z
          .string()
          .min(1)
          .max(64 * 1024),
        value,
        "secret value",
      );
      const row = await getRow(id);
      const sealed = secrets.seal(parsed, `secret:${id}`);
      const now = clock.now();
      await store.run("UPDATE secrets SET nonce = ?, ciphertext = ?, tag = ?, updated_at = ? WHERE id = ?", [
        sealed.nonce,
        sealed.ciphertext,
        sealed.tag,
        now,
        id,
      ]);
      return {
        id,
        ref: secretRef(id),
        kind: row.kind,
        label: row.label,
        set: true,
        fingerprint: secrets.fingerprint(parsed),
        createdAt: Number(row.created_at),
        updatedAt: now,
      };
    },

    /** @param {string} id */
    async remove(id) {
      const result = await store.run("DELETE FROM secrets WHERE id = ?", [id]);
      if (result.changes === 0) throw notFound(`secret ${id} not found`);
    },

    /**
     * In-process only: plaintext of a secret id.
     * @param {string} id
     * @returns {Promise<string>}
     */
    async reveal(id) {
      const row = await getRow(id);
      return decrypt(row).toString("utf8");
    },

    /**
     * In-process only: resolves a `secret:<id>` ref to its plaintext; null/undefined pass through.
     * @param {string | null | undefined} ref
     * @returns {Promise<string | null>}
     */
    async resolve(ref) {
      if (ref === null || ref === undefined) return null;
      if (!isSecretRef(ref)) throw new VespiaryError("E_INVALID", "not a secret reference");
      return service.reveal(refToId(ref));
    },
  };
  return service;
}

/** @typedef {ReturnType<typeof createSecretsService>} SecretsService */
