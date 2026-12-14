import { createHash, timingSafeEqual } from "node:crypto";

import { z } from "zod";

import { notFound } from "../core/errors.js";
import { newShortCode, randomToken } from "../core/ids.js";
import { fromFlag, fromJson, parseInput, toBuffer, toJson } from "./shared.js";

/** @import { ServiceDeps } from './shared.js' */

const SETUP_CODE_TTL_MS = 30 * 60_000;
const INVITE_TTL_MS = 24 * 3_600_000;
const LAST_SEEN_RESOLUTION_MS = 60_000;
/** However often it is used, a session ends this long after its passkey sign-in, so a stolen cookie does not last. */
export const SESSION_MAX_AGE_MS = 30 * 86_400_000;

/** @param {string} value */
const sha256 = (value) => createHash("sha256").update(value).digest("hex");

/**
 * @param {string} a hex digest
 * @param {string} b hex digest
 */
const sameDigest = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));

/**
 * @typedef {object} WebSession
 * @property {string} idHash
 * @property {string | null} credentialId
 * @property {string | null} userLabel
 * @property {number} createdAt
 * @property {number} expiresAt
 * @property {number} lastSeenAt
 * @property {string | null} ip
 * @property {string | null} userAgent
 */

/**
 * @typedef {object} WebAuthnCredential
 * @property {string} id            base64url credential id
 * @property {string} userLabel
 * @property {Buffer} publicKey
 * @property {number} counter
 * @property {string[]} transports
 * @property {string | null} aaguid
 * @property {number} createdAt
 * @property {number | null} lastUsedAt
 */

const credentialSchema = z.strictObject({
  id: z.string().min(1).max(1024),
  userLabel: z.string().trim().min(1).max(100),
  publicKey: z.instanceof(Uint8Array),
  counter: z.number().int().min(0).default(0),
  transports: z.array(z.string().min(1).max(32)).max(8).default([]),
  aaguid: z.string().min(1).max(64).nullable().optional(),
});

/**
 * @param {any} row
 * @returns {WebSession}
 */
const toSession = (row) => ({
  idHash: row.id_hash,
  credentialId: row.credential_id ?? null,
  userLabel: row.user_label ?? null,
  createdAt: Number(row.created_at),
  expiresAt: Number(row.expires_at),
  lastSeenAt: Number(row.last_seen_at),
  ip: row.ip ?? null,
  userAgent: row.user_agent ?? null,
});

/**
 * @param {any} row
 * @returns {WebAuthnCredential}
 */
const toCredential = (row) => ({
  id: row.id,
  userLabel: row.user_label,
  publicKey: toBuffer(row.public_key),
  counter: Number(row.counter),
  transports: fromJson(row.transports, []),
  aaguid: row.aaguid ?? null,
  createdAt: Number(row.created_at),
  lastUsedAt: row.last_used_at === null || row.last_used_at === undefined ? null : Number(row.last_used_at),
});

/**
 * Storage for the passkey dashboard: sessions (only SHA-256 of the session id is stored), the one-time setup code,
 * registration invites and WebAuthn credentials. The WebAuthn ceremonies themselves live in `src/api/auth/`.
 * @param {ServiceDeps} deps
 */
export function createWebSessionsService({ store, tx, clock }) {
  const service = {
    /**
     * @param {{ credentialId: string | null, ttlMs: number, ip?: string | null, userAgent?: string | null }} input
     * @returns {Promise<{ sessionId: string, expiresAt: number }>} the raw id goes into the cookie only
     */
    async create(input) {
      const sessionId = randomToken(32);
      const now = clock.now();
      const expiresAt = now + Math.min(input.ttlMs, SESSION_MAX_AGE_MS);
      await store.run(
        `INSERT INTO web_sessions (id_hash, credential_id, created_at, expires_at, last_seen_at, ip, user_agent)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          sha256(sessionId),
          input.credentialId,
          now,
          expiresAt,
          now,
          input.ip ?? null,
          input.userAgent?.slice(0, 500) ?? null,
        ],
      );
      return { sessionId, expiresAt };
    },

    /**
     * Valid session → sliding expiry pushed to now + ttlMs, never past SESSION_MAX_AGE_MS after it was created.
     * Expired sessions are deleted.
     * @param {string} sessionId
     * @param {{ ttlMs: number }} options
     * @returns {Promise<WebSession | null>}
     */
    async verify(sessionId, options) {
      if (!sessionId || sessionId.length > 200) return null;
      const idHash = sha256(sessionId);
      const row = await store.get(
        `SELECT s.*, c.user_label FROM web_sessions s LEFT JOIN webauthn_credentials c ON c.id = s.credential_id
         WHERE s.id_hash = ?`,
        [idHash],
      );
      if (!row) return null;
      const now = clock.now();
      if (Number(row.expires_at) <= now) {
        await store.run("DELETE FROM web_sessions WHERE id_hash = ?", [idHash]);
        return null;
      }
      const session = toSession(row);
      if (now - session.lastSeenAt >= LAST_SEEN_RESOLUTION_MS) {
        const expiresAt = Math.min(now + options.ttlMs, session.createdAt + SESSION_MAX_AGE_MS);
        await store.run("UPDATE web_sessions SET last_seen_at = ?, expires_at = ? WHERE id_hash = ?", [
          now,
          expiresAt,
          idHash,
        ]);
        return { ...session, lastSeenAt: now, expiresAt };
      }
      return session;
    },

    /** @param {string} sessionId */
    async revoke(sessionId) {
      const result = await store.run("DELETE FROM web_sessions WHERE id_hash = ?", [sha256(sessionId)]);
      return result.changes > 0;
    },

    /** @param {string} idHash */
    async revokeByHash(idHash) {
      const result = await store.run("DELETE FROM web_sessions WHERE id_hash = ?", [idHash]);
      return result.changes > 0;
    },

    async revokeAll() {
      const result = await store.run("DELETE FROM web_sessions");
      return result.changes;
    },

    /** @returns {Promise<WebSession[]>} */
    async list() {
      const rows = await store.all(
        `SELECT s.*, c.user_label FROM web_sessions s LEFT JOIN webauthn_credentials c ON c.id = s.credential_id
         WHERE s.expires_at > ? ORDER BY s.last_seen_at DESC`,
        [clock.now()],
      );
      return rows.map(toSession);
    },

    async pruneExpired() {
      const now = clock.now();
      const sessions = await store.run("DELETE FROM web_sessions WHERE expires_at <= ?", [now]);
      await store.run("DELETE FROM registration_invites WHERE expires_at <= ?", [now]);
      return sessions.changes;
    },

    /** @returns {Promise<{ completed: boolean, codeActive: boolean, codeExpiresAt: number | null }>} */
    async setupState() {
      const row = await store.get("SELECT * FROM setup_state WHERE id = 1");
      const expiresAt =
        row?.setup_code_expires_at === null || row?.setup_code_expires_at === undefined
          ? null
          : Number(row.setup_code_expires_at);
      return {
        completed: fromFlag(row?.completed),
        codeActive: Boolean(row?.setup_code_hash) && expiresAt !== null && expiresAt > clock.now(),
        codeExpiresAt: expiresAt,
      };
    },

    /**
     * New one-time setup code (replaces any previous one). Null once setup is complete.
     * @param {{ ttlMs?: number }} [options]
     * @returns {Promise<{ code: string, expiresAt: number } | null>}
     */
    async createSetupCode(options = {}) {
      return tx.run(async () => {
        const state = await service.setupState();
        if (state.completed) return null;
        const code = `${newShortCode(4)}-${newShortCode(4)}`;
        const expiresAt = clock.now() + (options.ttlMs ?? SETUP_CODE_TTL_MS);
        await store.run(
          `INSERT INTO setup_state (id, completed, setup_code_hash, setup_code_expires_at) VALUES (1, 0, ?, ?)
           ON CONFLICT (id) DO UPDATE SET setup_code_hash = excluded.setup_code_hash,
             setup_code_expires_at = excluded.setup_code_expires_at`,
          [sha256(code), expiresAt],
        );
        return { code, expiresAt };
      });
    },

    /**
     * @param {string} code  case-insensitive, dash optional
     * @returns {Promise<boolean>}
     */
    async verifySetupCode(code) {
      const row = await store.get("SELECT * FROM setup_state WHERE id = 1");
      if (!row || fromFlag(row.completed) || !row.setup_code_hash) return false;
      if (Number(row.setup_code_expires_at) <= clock.now()) return false;
      const normalized = code
        .trim()
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, "");
      const formatted = normalized.length === 8 ? `${normalized.slice(0, 4)}-${normalized.slice(4)}` : normalized;
      return sameDigest(row.setup_code_hash, sha256(formatted));
    },

    async completeSetup() {
      await store.run(
        `INSERT INTO setup_state (id, completed, setup_code_hash, setup_code_expires_at) VALUES (1, 1, NULL, NULL)
         ON CONFLICT (id) DO UPDATE SET completed = 1, setup_code_hash = NULL, setup_code_expires_at = NULL`,
      );
    },

    /**
     * @param {{ label: string, ttlMs?: number }} input
     * @returns {Promise<{ code: string, expiresAt: number, label: string }>}
     */
    async createInvite(input) {
      const label = parseInput(z.string().trim().min(1).max(100), input.label, "invite label");
      const code = randomToken(24);
      const expiresAt = clock.now() + (input.ttlMs ?? INVITE_TTL_MS);
      await store.run("INSERT INTO registration_invites (code_hash, label, expires_at) VALUES (?, ?, ?)", [
        sha256(code),
        label,
        expiresAt,
      ]);
      return { code, expiresAt, label };
    },

    /**
     * Valid invite → its label (still usable). Use `consumeInvite` once registration succeeds.
     * @param {string} code
     * @returns {Promise<{ label: string, expiresAt: number } | null>}
     */
    async checkInvite(code) {
      const row = await store.get("SELECT * FROM registration_invites WHERE code_hash = ?", [sha256(code)]);
      if (!row || Number(row.expires_at) <= clock.now()) return null;
      return { label: row.label, expiresAt: Number(row.expires_at) };
    },

    /**
     * @param {string} code
     * @returns {Promise<{ label: string } | null>}
     */
    async consumeInvite(code) {
      const row = await store.get(
        "DELETE FROM registration_invites WHERE code_hash = ? AND expires_at > ? RETURNING label",
        [sha256(code), clock.now()],
      );
      return row ? { label: row.label } : null;
    },

    async listInvites() {
      const rows = await store.all("SELECT * FROM registration_invites WHERE expires_at > ? ORDER BY expires_at", [
        clock.now(),
      ]);
      return rows.map((row) => ({
        idHash: /** @type {string} */ (row.code_hash).slice(0, 16),
        label: row.label,
        expiresAt: Number(row.expires_at),
      }));
    },

    /**
     * Withdraws an open invite by the `idHash` that `listInvites` shows.
     * @param {string} idHash
     * @returns {Promise<boolean>} whether an invite was removed
     */
    async revokeInvite(idHash) {
      const prefix = parseInput(z.string().regex(/^[0-9a-f]{16}$/), idHash, "invite id");
      const result = await store.run("DELETE FROM registration_invites WHERE code_hash LIKE ?", [`${prefix}%`]);
      return result.changes > 0;
    },

    /** @returns {Promise<WebAuthnCredential[]>} */
    async listCredentials() {
      const rows = await store.all("SELECT * FROM webauthn_credentials ORDER BY created_at");
      return rows.map(toCredential);
    },

    /**
     * @param {string} id
     * @returns {Promise<WebAuthnCredential | null>}
     */
    async getCredential(id) {
      const row = await store.get("SELECT * FROM webauthn_credentials WHERE id = ?", [id]);
      return row ? toCredential(row) : null;
    },

    /**
     * @param {z.input<typeof credentialSchema>} input
     * @returns {Promise<WebAuthnCredential>}
     */
    async addCredential(input) {
      const data = parseInput(credentialSchema, input, "credential");
      await store.run(
        `INSERT INTO webauthn_credentials (id, user_label, public_key, counter, transports, aaguid, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          data.id,
          data.userLabel,
          Buffer.from(data.publicKey),
          data.counter,
          toJson(data.transports),
          data.aaguid ?? null,
          clock.now(),
        ],
      );
      const created = await service.getCredential(data.id);
      return /** @type {WebAuthnCredential} */ (created);
    },

    /**
     * @param {string} id
     * @param {number} counter
     */
    async touchCredential(id, counter) {
      const result = await store.run("UPDATE webauthn_credentials SET counter = ?, last_used_at = ? WHERE id = ?", [
        counter,
        clock.now(),
        id,
      ]);
      if (result.changes === 0) throw notFound(`credential ${id} not found`);
    },

    /**
     * Also ends that credential's sessions.
     * @param {string} id
     */
    async removeCredential(id) {
      await tx.run(async () => {
        await store.run("DELETE FROM web_sessions WHERE credential_id = ?", [id]);
        const result = await store.run("DELETE FROM webauthn_credentials WHERE id = ?", [id]);
        if (result.changes === 0) throw notFound(`credential ${id} not found`);
      });
    },
  };
  return service;
}

/** @typedef {ReturnType<typeof createWebSessionsService>} WebSessionsService */
