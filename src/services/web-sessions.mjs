import { hash } from 'node:crypto';

import { MINUTE_MS } from '#core/constants.mjs';
import { unauthenticated } from '#core/errors.mjs';
import { randomToken } from '#core/ids.mjs';
import { bindOperations } from '#core/operations.mjs';
import { fromJson } from '#store/columns.mjs';
import { forReference } from '#store/sql.mjs';

import {
  LAST_USED_RESOLUTION_MS,
  SESSION_ID_BYTES,
  SESSION_ID_MAX_LENGTH,
  SESSION_MAX_AGE_MS,
  USER_AGENT_MAX,
} from './constants.mjs';
import { readMemberships } from './memberships.mjs';
import { noteUse } from './note-use.mjs';
import { lockPeople } from './people-checks.mjs';
import { endLinkCodes } from './private-chats.mjs';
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
  'p.permissions AS person_permissions, p.member_of AS person_member_of FROM web_sessions s ' +
  'LEFT JOIN webauthn_credentials c ON c.id = s.credential_id LEFT JOIN people p ON p.id = c.person_id';

/**
 * Maps a `web_sessions` row joined with its credential's label and its
 * person's name and rights.
 *
 * @param {ServiceDeps} deps - The store, for the groups the person is in
 * @param {Row} row - The row
 * @returns {Promise<WebSession>} The session
 */
const toSession = async ({ store }, row) => {
  const [personGroups = []] = await readMemberships(store, [
    {
      roles: row.person_roles,
      permissions: row.person_permissions,
      member_of: row.person_member_of,
    },
  ]);

  return {
    idHash: row.id_hash,
    credentialId: row.credential_id ?? null,
    confirmedWith: row.confirmed_with ?? row.credential_id ?? null,
    userLabel: row.user_label ?? null,
    personId: row.person_id ?? null,
    personName: row.person_name ?? null,
    personRoles: fromJson(row.person_roles, []),
    personPermissions: fromJson(row.person_permissions, null),
    personGroups,
    createdAt: Number(row.created_at),
    confirmedUntil:
      row.confirmed_until === null ? null : Number(row.confirmed_until),
    expiresAt: Number(row.expires_at),
    lastSeenAt: Number(row.last_seen_at),
    ip: row.ip ?? null,
    userAgent: row.user_agent ?? null,
  };
};

/**
 * What stays the same when a confirmation gives a session a new id: the hash
 * of its first id, which every later id starts with. What a browser began
 * before the confirmation is kept under it, such as a sign-in at a Git host.
 *
 * @param {string} sessionId - The raw session id
 * @returns {string} The key
 */
const keyOf = sessionId => {
  const [key = '', later] = sessionId.split('.');

  return later === undefined ? hash('sha256', sessionId) : key;
};

/**
 * What a browser must send beside a session's cookie. A cookie goes to every
 * port of its host name, while what a page stores stays with its own port.
 * Both come from the master key, so nothing more is stored and they hold on
 * every member, after a restart and after a passkey confirmation.
 *
 * @param {ServiceDeps} deps - The installation's key
 * @param {string} sessionId - The raw session id from the cookie
 * @returns {{ key: string, view: string }} The key every request sends, and
 * the one that only reads, for the addresses a browser loads by itself
 */
const browserKeys = ({ secrets }, sessionId) => ({
  key: secrets.mac('dashboard-page', keyOf(sessionId)),
  view: secrets.mac('dashboard-view', keyOf(sessionId)),
});

/**
 * @param {number} now - When a passkey was used
 * @param {number | undefined} minutes - The window then
 * @returns {number | null} Until when it counts, null when not said
 */
const until = (now, minutes) =>
  minutes === undefined ? null : now + minutes * MINUTE_MS;

/**
 * Starts a dashboard session; only the SHA-256 of its id is stored. Refused
 * when the passkey was removed since it was checked.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {{ credentialId: string | null, ttlMs: number, ip?: string | null,
 * userAgent?: string | null, previous?: string | null,
 * confirmationMinutes?: number }} input - The passkey signed in with, the
 * session's lifetime, the client and how long the sign-in counts as a
 * confirmation
 * @returns {Promise<{ sessionId: string, expiresAt: number }>} The raw id,
 * which goes into the cookie only
 */
const create = async ({ store, clock, events }, input) => {
  const sessionId = randomToken(SESSION_ID_BYTES);
  const now = clock.now();
  const expiresAt = now + Math.min(input.ttlMs, SESSION_MAX_AGE_MS);

  const previous = input.previous ? hash('sha256', input.previous) : null;
  const next = hash('sha256', sessionId);
  await store.tx(async () => {
    // One order of row locks everywhere: sessions, then passkeys, then
    // browsers. The insert locks the passkey, so the old session goes first.
    if (previous) {
      await store.run('DELETE FROM web_sessions WHERE id_hash = ?', [previous]);
    }

    if (input.credentialId) {
      const passkey = await store.get(
        `SELECT id FROM webauthn_credentials WHERE id = ?${forReference(store)}`,
        [input.credentialId]
      );

      if (!passkey) {
        throw unauthenticated('this passkey is not registered here');
      }
    }

    await store.run(
      `INSERT INTO web_sessions (id_hash, credential_id, created_at, expires_at, last_seen_at, ip, user_agent, confirmed_until)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        next,
        input.credentialId,
        now,
        expiresAt,
        now,
        input.ip ?? null,
        input.userAgent?.slice(0, USER_AGENT_MAX) ?? null,
        until(now, input.confirmationMinutes),
      ]
    );

    if (previous) {
      // The old session can already have expired. Its devices still know who
      // owned it, even when the browser signs in with a different passkey.
      await store.run(
        `UPDATE push_devices SET session_hash = ?, credential_id = ?
      WHERE session_hash = ? AND person_id IN
      (SELECT person_id FROM webauthn_credentials WHERE id = ?)`,
        [next, input.credentialId, previous, input.credentialId]
      );
      await store.run('DELETE FROM push_devices WHERE session_hash = ?', [
        previous,
      ]);
    }
  });
  if (previous) {
    events.revoke(`session:${previous}`);
  }
  return { sessionId, expiresAt };
};

/**
 * Renews a live session after its person confirmed with a passkey: it counts
 * as signed in now, under a new id. The old id ends at once, or a copy of the
 * cookie taken long ago would be confirmed too. Only a session of that same
 * person is renewed, and only while the confirming passkey is still theirs.
 *
 * @param {ServiceDeps} deps - The store, clock and event bus
 * @param {string} sessionId - The raw session id
 * @param {{ personId: string, credentialId?: string, ttlMs: number,
 * confirmationMinutes?: number }} confirmed - Whose passkey it was, which one,
 * the session's lifetime and how long the confirmation counts
 * @returns {Promise<{ sessionId: string, expiresAt: number } | null>} Its new
 * raw id and expiry, or null when it ended or is somebody else's
 */
const confirm = async (deps, sessionId, confirmed) => {
  const { personId, credentialId, ttlMs, confirmationMinutes } = confirmed;
  const { store, clock, events } = deps;
  const idHash = hash('sha256', sessionId);
  const renewedId = `${keyOf(sessionId)}.${randomToken(SESSION_ID_BYTES)}`;
  const now = clock.now();
  const expiresAt = now + Math.min(ttlMs, SESSION_MAX_AGE_MS);
  const renewed = await store.tx(async () => {
    // Every removal and move of a passkey holds this lock, so the conditions
    // below see it, and none starts before this commits. `changes` is checked.
    await lockPeople(deps);

    const result = await store.run(
      `UPDATE web_sessions SET id_hash = ?, created_at = ?, last_seen_at = ?, expires_at = ?, confirmed_with = ?, confirmed_until = ?
     WHERE id_hash = ? AND expires_at > ?
       AND credential_id IN (SELECT id FROM webauthn_credentials WHERE person_id = ?)
       AND COALESCE(?, credential_id) IN (SELECT id FROM webauthn_credentials WHERE person_id = ?)`,
      [
        hash('sha256', renewedId),
        now,
        now,
        expiresAt,
        credentialId ?? null,
        until(now, confirmationMinutes),
        idHash,
        now,
        personId,
        credentialId ?? null,
        personId,
      ]
    );

    if (result.changes) {
      await store.run(
        'UPDATE push_devices SET session_hash = ? WHERE session_hash = ?',
        [hash('sha256', renewedId), idHash]
      );
    }
    return result;
  });
  if (renewed.changes === 0) {
    return null;
  }

  // Streams opened with the old id connect again with the new one.
  events.revoke(`session:${idHash}`);

  return { sessionId: renewedId, expiresAt };
};

/**
 * Checks a session cookie. A valid session's sliding expiry moves to now +
 * `ttlMs`, never past `SESSION_MAX_AGE_MS` after it was created or last
 * confirmed; an expired session is deleted.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {string} sessionId - The raw session id from the cookie
 * @param {{ ttlMs: number }} options - The sliding lifetime
 * @returns {Promise<(WebSession & { key: string }) | null>} The session with
 * what a new id does not change, or null
 */
const verify = async (deps, sessionId, options) => {
  const { store, clock } = deps;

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

  const found = await toSession(deps, row);
  const session = { ...found, key: keyOf(sessionId) };

  if (now - session.lastSeenAt < LAST_USED_RESOLUTION_MS) {
    return session;
  }

  const expiresAt = Math.min(
    now + options.ttlMs,
    session.createdAt + SESSION_MAX_AGE_MS
  );

  await noteUse(deps.log, idHash, () =>
    store.run(
      'UPDATE web_sessions SET last_seen_at = ?, expires_at = ? WHERE id_hash = ?',
      [now, expiresAt, idHash]
    )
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
const lookup = async (deps, idHash) => {
  const { store, clock } = deps;
  const row = await store.get(`${SELECT_SESSIONS} WHERE s.id_hash = ?`, [
    idHash,
  ]);

  return row && Number(row.expires_at) > clock.now()
    ? toSession(deps, row)
    : null;
};

/**
 * Ends a session by the digest of its id. Whoever ends one of the list may be
 * shutting somebody out, who could hold a link code made in it, so no open code
 * outlives that.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} idHash - The session id's SHA-256, hex
 * @param {{ signOut?: boolean }} [options] - Whether its own browser ends it,
 * which keeps the codes
 * @returns {Promise<boolean>} Whether the session existed
 */
const revokeByHash = async (deps, idHash, { signOut = false } = {}) => {
  const { store, events } = deps;
  const result = await store.tx(async () => {
    if (!signOut) {
      await lockPeople(deps);
    }
    const removed = await store.run(
      'DELETE FROM web_sessions WHERE id_hash = ?',
      [idHash]
    );
    await store.run('DELETE FROM push_devices WHERE session_hash = ?', [
      idHash,
    ]);
    if (!signOut && removed.changes > 0) {
      await endLinkCodes(deps);
    }
    return removed;
  });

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
  revokeByHash(deps, hash('sha256', sessionId), { signOut: true });

/**
 * Ends every session.
 *
 * @param {ServiceDeps} deps - The store
 * @returns {Promise<number>} How many sessions ended
 */
const revokeAll = async deps => {
  const { store, events } = deps;
  const result = await store.tx(async () => {
    // Takes many session rows: the lock keeps a removal, which does too, out.
    await lockPeople(deps);

    const removed = await store.run('DELETE FROM web_sessions');
    await store.run('DELETE FROM push_devices');
    await endLinkCodes(deps);
    return removed;
  });
  events.revoke('sessions');

  return result.changes;
};

/**
 * Lists the live sessions, most recently seen first.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @returns {Promise<WebSession[]>} The sessions
 */
const list = async deps => {
  const { store, clock } = deps;
  const rows = await store.all(
    `${SELECT_SESSIONS} WHERE s.expires_at > ? ORDER BY s.last_seen_at DESC`,
    [clock.now()]
  );

  return Promise.all(rows.map(row => toSession(deps, row)));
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
 * @returns {BoundOperations<{ browserKeys: typeof browserKeys, create: typeof
 * create, confirm: typeof confirm,
 * verify: typeof verify, lookup: typeof lookup, revoke: typeof revoke,
 * revokeByHash: typeof revokeByHash, revokeAll: typeof revokeAll, list: typeof
 * list, pruneExpired: typeof pruneExpired, setupState: typeof setupState,
 * wizardState: typeof wizardState, updateWizard: typeof updateWizard,
 * createSetupCode: typeof createSetupCode, verifySetupCode: typeof
 * verifySetupCode, completeSetup: typeof completeSetup, createInvite: typeof
 * createInvite, inviteFor: typeof inviteFor, checkInvite: typeof checkInvite,
 * consumeInvite: typeof consumeInvite, listInvites: typeof listInvites,
 * revokeInvite: typeof revokeInvite, listCredentials: typeof listCredentials,
 * getCredential: typeof getCredential, addCredential: typeof addCredential,
 * addFirstPasskey: typeof addFirstPasskey, addPasskeyFor: typeof addPasskeyFor,
 * updateCredential: typeof updateCredential, touchCredential: typeof
 * touchCredential, removeCredential: typeof removeCredential }>} The bound session operations
 */
export const createWebSessionsService = (deps, { people }) =>
  bindOperations(
    { ...deps, people },
    {
      browserKeys,
      create,
      confirm,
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
