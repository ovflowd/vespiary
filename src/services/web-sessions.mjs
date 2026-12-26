import { hash } from 'node:crypto';

import { randomToken } from '#core/ids.mjs';
import { bindOperations } from '#core/operations.mjs';
import { fromJson } from '#store/columns.mjs';

import {
  LAST_USED_RESOLUTION_MS,
  SESSION_ID_BYTES,
  SESSION_ID_MAX_LENGTH,
  SESSION_MAX_AGE_MS,
  USER_AGENT_MAX,
} from './constants.mjs';
import {
  addCredential,
  getCredential,
  listCredentials,
  removeCredential,
  touchCredential,
  updateCredential,
} from './web-credentials.mjs';
import { addFirstPasskey, addPasskeyFor, inviteFor } from './web-people.mjs';
import {
  checkInvite,
  completeSetup,
  consumeInvite,
  createInvite,
  createSetupCode,
  listInvites,
  revokeInvite,
  setupState,
  wizardState,
  updateWizard,
  verifySetupCode,
} from './web-setup.mjs';

/** @import { Row } from '#store/types.d.ts' */
/**
 * @import {
 *   PeopleService,
 *   ServiceDeps,
 *   WebAuthnCredential,
 *   WebSession,
 *   WebSessionsService,
 * } from './types.d.ts'
 */
/** @import { BoundOperations } from './types.d.ts' */

const SELECT_SESSIONS =
  'SELECT s.*, c.user_label, c.person_id, p.name AS person_name, p.roles AS person_roles, ' +
  'p.permissions AS person_permissions FROM web_sessions s ' +
  'LEFT JOIN webauthn_credentials c ON c.id = s.credential_id LEFT JOIN people p ON p.id = c.person_id';

/**
 * Maps a `web_sessions` row joined with its credential's label and its
 * person's name, roles and permissions.
 *
 * @param {Row} row - The row
 * @returns {WebSession} The session
 */
const toSession = row => ({
  idHash: row.id_hash,
  credentialId: row.credential_id ?? null,
  userLabel: row.user_label ?? null,
  personId: row.person_id ?? null,
  personName: row.person_name ?? null,
  personRoles: fromJson(row.person_roles, []),
  personPermissions: fromJson(row.person_permissions, null),
  createdAt: Number(row.created_at),
  expiresAt: Number(row.expires_at),
  lastSeenAt: Number(row.last_seen_at),
  ip: row.ip ?? null,
  userAgent: row.user_agent ?? null,
});

/**
 * Starts a dashboard session; only the SHA-256 of its id is stored.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {{ credentialId: string | null, ttlMs: number, ip?: string | null,
 * userAgent?: string | null }} input - The passkey signed in with, the
 * session's lifetime and the client
 * @returns {Promise<{ sessionId: string, expiresAt: number }>} The raw id,
 * which goes into the cookie only
 */
const create = async ({ store, clock }, input) => {
  const sessionId = randomToken(SESSION_ID_BYTES);
  const now = clock.now();
  const expiresAt = now + Math.min(input.ttlMs, SESSION_MAX_AGE_MS);

  await store.run(
    `INSERT INTO web_sessions (id_hash, credential_id, created_at, expires_at, last_seen_at, ip, user_agent)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      hash('sha256', sessionId),
      input.credentialId,
      now,
      expiresAt,
      now,
      input.ip ?? null,
      input.userAgent?.slice(0, USER_AGENT_MAX) ?? null,
    ]
  );

  return { sessionId, expiresAt };
};

/**
 * Checks a session cookie. A valid session's sliding expiry moves to now +
 * `ttlMs`, never past `SESSION_MAX_AGE_MS` after it was created; an expired
 * session is deleted.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {string} sessionId - The raw session id from the cookie
 * @param {{ ttlMs: number }} options - The sliding lifetime
 * @returns {Promise<WebSession | null>} The session, or null
 */
const verify = async ({ store, clock }, sessionId, options) => {
  if (!sessionId || sessionId.length > SESSION_ID_MAX_LENGTH) {
    return null;
  }

  const idHash = hash('sha256', sessionId);
  const row = await store.get(`${SELECT_SESSIONS} WHERE s.id_hash = ?`, [
    idHash,
  ]);

  if (!row) {
    return null;
  }

  const now = clock.now();

  if (Number(row.expires_at) <= now) {
    await store.run('DELETE FROM web_sessions WHERE id_hash = ?', [idHash]);

    return null;
  }

  const session = toSession(row);

  if (now - session.lastSeenAt < LAST_USED_RESOLUTION_MS) {
    return session;
  }

  const expiresAt = Math.min(
    now + options.ttlMs,
    session.createdAt + SESSION_MAX_AGE_MS
  );

  await store.run(
    'UPDATE web_sessions SET last_seen_at = ?, expires_at = ? WHERE id_hash = ?',
    [now, expiresAt, idHash]
  );

  return { ...session, lastSeenAt: now, expiresAt };
};

/**
 * Reads a live session by the digest of its id, without moving its expiry:
 * for a check of a stream it already let in.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {string} idHash - The session id's SHA-256, hex
 * @returns {Promise<WebSession | null>} The session, or null once it ended
 * or expired
 */
const lookup = async ({ store, clock }, idHash) => {
  const row = await store.get(`${SELECT_SESSIONS} WHERE s.id_hash = ?`, [
    idHash,
  ]);

  return row && Number(row.expires_at) > clock.now() ? toSession(row) : null;
};

/**
 * Ends a session by the digest of its id.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} idHash - The session id's SHA-256, hex
 * @returns {Promise<boolean>} Whether the session existed
 */
const revokeByHash = async ({ store, events }, idHash) => {
  const result = await store.run('DELETE FROM web_sessions WHERE id_hash = ?', [
    idHash,
  ]);

  events.revoke(`session:${idHash}`);
  return result.changes > 0;
};

/**
 * Ends a session (sign-out).
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} sessionId - The raw session id
 * @returns {Promise<boolean>} Whether the session existed
 */
const revoke = (deps, sessionId) =>
  revokeByHash(deps, hash('sha256', sessionId));

/**
 * Ends every session.
 *
 * @param {ServiceDeps} deps - The store
 * @returns {Promise<number>} How many sessions ended
 */
const revokeAll = async ({ store, events }) => {
  const result = await store.run('DELETE FROM web_sessions');
  events.revoke('sessions');

  return result.changes;
};

/**
 * Lists the live sessions, most recently seen first.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @returns {Promise<WebSession[]>} The sessions
 */
const list = async ({ store, clock }) => {
  const rows = await store.all(
    `${SELECT_SESSIONS} WHERE s.expires_at > ? ORDER BY s.last_seen_at DESC`,
    [clock.now()]
  );

  return rows.map(toSession);
};

/**
 * Deletes expired sessions and invites.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @returns {Promise<number>} How many sessions were deleted
 */
const pruneExpired = async ({ store, clock }) => {
  const now = clock.now();
  const sessions = await store.run(
    'DELETE FROM web_sessions WHERE expires_at <= ?',
    [now]
  );

  await store.run('DELETE FROM registration_invites WHERE expires_at <= ?', [
    now,
  ]);

  return sessions.changes;
};

/**
 * Storage for the passkey dashboard: sessions (only SHA-256 of the session
 * id is stored), the one-time setup code, registration invites and WebAuthn
 * credentials, each passkey and invite a person's. The WebAuthn ceremonies
 * themselves live in `src/api/auth/`.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {{ people: PeopleService }} services - The people passkeys and
 * invites belong to
 * @returns {BoundOperations<{ create: typeof create, verify: typeof verify,
 * lookup: typeof lookup, revoke: typeof revoke, revokeByHash: typeof
 * revokeByHash, revokeAll: typeof revokeAll, list: typeof list, pruneExpired:
 * typeof pruneExpired, setupState: typeof setupState, wizardState: typeof
 * wizardState, updateWizard: typeof updateWizard, createSetupCode: typeof
 * createSetupCode, verifySetupCode: typeof verifySetupCode, completeSetup:
 * typeof completeSetup, createInvite: typeof createInvite, inviteFor: typeof
 * inviteFor, checkInvite: typeof checkInvite, consumeInvite: typeof
 * consumeInvite, listInvites: typeof listInvites, revokeInvite: typeof
 * revokeInvite, listCredentials: typeof listCredentials, getCredential: typeof
 * getCredential, addCredential: typeof addCredential, addFirstPasskey: typeof
 * addFirstPasskey, addPasskeyFor: typeof addPasskeyFor, updateCredential:
 * typeof updateCredential, touchCredential: typeof touchCredential,
 * removeCredential: typeof removeCredential }>} The bound session operations
 */
export const createWebSessionsService = (deps, { people }) =>
  bindOperations(
    { ...deps, people },
    {
      create,
      verify,
      lookup,
      revoke,
      revokeByHash,
      revokeAll,
      list,
      pruneExpired,
      setupState,
      wizardState,
      updateWizard,
      createSetupCode,
      verifySetupCode,
      completeSetup,
      createInvite,
      inviteFor,
      checkInvite,
      consumeInvite,
      listInvites,
      revokeInvite,
      listCredentials,
      getCredential,
      addCredential,
      addFirstPasskey,
      addPasskeyFor,
      updateCredential,
      touchCredential,
      removeCredential,
    }
  );
