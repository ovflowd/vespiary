import { createHash, timingSafeEqual } from "node:crypto";

import { z } from "zod";

import { notFound } from "../core/errors.js";
import { ID_PREFIX, newId, randomToken } from "../core/ids.js";
import { fromFlag, parseInput } from "./shared.js";

/** @import { ServiceDeps } from './shared.js' */

export const TOKEN_ROLES = /** @type {const} */ (["admin", "orchestrator", "agent", "observer", "node"]);
/** kv namespace mapping a node token id to the node id it joined as; pruned along with its token. */
export const TOKEN_BINDINGS = "cluster-tokens";
const TOKEN_PREFIX = "vsp";
const LAST_USED_RESOLUTION_MS = 60_000;

/** @typedef {typeof TOKEN_ROLES[number]} TokenRole */

/**
 * @typedef {object} ApiToken
 * @property {string} id
 * @property {string} label
 * @property {TokenRole} role
 * @property {string | null} scope       e.g. `job:<id>` for per-job agent tokens
 * @property {number} createdAt
 * @property {number | null} lastUsedAt
 * @property {number | null} expiresAt
 * @property {boolean} revoked
 */

const createSchema = z.strictObject({
  label: z.string().trim().min(1).max(200),
  role: z.enum(TOKEN_ROLES),
  ttl: z.number().int().min(1000).nullable().optional(),
  scope: z.string().min(1).max(200).nullable().optional(),
});

/** @param {string} secret */
const hash = (secret) => createHash("sha256").update(secret).digest("hex");

/**
 * @param {any} row
 * @returns {ApiToken}
 */
function toToken(row) {
  return {
    id: row.id,
    label: row.label,
    role: row.role,
    scope: row.scope ?? null,
    createdAt: Number(row.created_at),
    lastUsedAt: row.last_used_at === null || row.last_used_at === undefined ? null : Number(row.last_used_at),
    expiresAt: row.expires_at === null || row.expires_at === undefined ? null : Number(row.expires_at),
    revoked: fromFlag(row.revoked),
  };
}

/**
 * Bearer tokens look like `vsp_<id>_<secret>`: the id selects the row, the secret is compared by SHA-256 digest in
 * constant time. Only the digest is stored; the token is shown once at creation.
 * @param {ServiceDeps} deps
 */
export function createTokensService({ store, tx, clock }) {
  return {
    /**
     * @param {z.input<typeof createSchema>} input  ttl in ms (null = never expires)
     * @returns {Promise<{ id: string, token: string, role: TokenRole, label: string, expiresAt: number | null }>}
     */
    async create(input) {
      const data = parseInput(createSchema, input, "token");
      const id = newId(ID_PREFIX.token);
      const secret = randomToken(32);
      const now = clock.now();
      const expiresAt = data.ttl ? now + data.ttl : null;
      await store.run(
        `INSERT INTO api_tokens (id, label, role, token_hash, scope, created_at, expires_at, revoked)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0)`,
        [id, data.label, data.role, hash(secret), data.scope ?? null, now, expiresAt],
      );
      return { id, token: `${TOKEN_PREFIX}_${id}_${secret}`, role: data.role, label: data.label, expiresAt };
    },

    /**
     * @param {string} token
     * @returns {Promise<{ id: string, role: TokenRole, label: string, scope: string | null } | null>}
     */
    async verify(token) {
      const match = /^vsp_([a-z]+_[0-9a-z]+)_([A-Za-z0-9_-]{20,})$/.exec(token);
      if (!match) return null;
      const id = /** @type {string} */ (match[1]);
      const secret = /** @type {string} */ (match[2]);
      const row = await store.get("SELECT * FROM api_tokens WHERE id = ?", [id]);
      const expected = Buffer.from(row?.token_hash ?? hash("missing"), "hex");
      const actual = Buffer.from(hash(secret), "hex");
      const equal = timingSafeEqual(expected, actual);
      if (!row || !equal || fromFlag(row.revoked)) return null;
      const now = clock.now();
      if (row.expires_at !== null && row.expires_at !== undefined && Number(row.expires_at) <= now) return null;
      if (row.last_used_at === null || now - Number(row.last_used_at) >= LAST_USED_RESOLUTION_MS) {
        await store.run("UPDATE api_tokens SET last_used_at = ? WHERE id = ?", [now, id]);
      }
      return { id, role: row.role, label: row.label, scope: row.scope ?? null };
    },

    /**
     * @param {{ includeRevoked?: boolean }} [query]
     * @returns {Promise<ApiToken[]>}
     */
    async list(query = {}) {
      const sql = query.includeRevoked
        ? "SELECT * FROM api_tokens ORDER BY created_at DESC"
        : "SELECT * FROM api_tokens WHERE revoked = 0 ORDER BY created_at DESC";
      const rows = await store.all(sql);
      return rows.map(toToken);
    },

    /**
     * @param {string} id
     * @returns {Promise<ApiToken>}
     */
    async get(id) {
      const row = await store.get("SELECT * FROM api_tokens WHERE id = ?", [id]);
      if (!row) throw notFound(`token ${id} not found`);
      return toToken(row);
    },

    /** @param {string} id */
    async revoke(id) {
      const result = await store.run("UPDATE api_tokens SET revoked = 1 WHERE id = ?", [id]);
      if (result.changes === 0) throw notFound(`token ${id} not found`);
    },

    /**
     * Revokes every token with this scope (e.g. a finished job's agent token).
     * @param {string} scope
     */
    async revokeScope(scope) {
      const result = await store.run("UPDATE api_tokens SET revoked = 1 WHERE scope = ? AND revoked = 0", [scope]);
      return result.changes;
    },

    /** Deletes revoked and long-expired rows, and the node bindings of tokens that are gone. */
    async prune() {
      return tx.run(async () => {
        const result = await store.run(
          "DELETE FROM api_tokens WHERE revoked = 1 OR (expires_at IS NOT NULL AND expires_at < ?)",
          [clock.now() - 7 * 86_400_000],
        );
        await store.run("DELETE FROM kv WHERE namespace = ? AND key NOT IN (SELECT id FROM api_tokens)", [
          TOKEN_BINDINGS,
        ]);
        return result.changes;
      });
    },
  };
}

/** @typedef {ReturnType<typeof createTokensService>} TokensService */
