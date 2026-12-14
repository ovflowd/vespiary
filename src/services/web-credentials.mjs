import { z } from 'zod';

import { notFound } from '#core/errors.mjs';

import { fromJson, num, parseInput, toBuffer, toJson } from './utils.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { ServiceDeps, WebAuthnCredential } from './types.d.ts' */

export const credentialSchema = z.strictObject({
  id: z.string().min(1).max(1024),
  userLabel: z.string().trim().min(1).max(100),
  publicKey: z.instanceof(Uint8Array),
  counter: z.number().int().min(0).default(0),
  transports: z.array(z.string().min(1).max(32)).max(8).default([]),
  aaguid: z.string().min(1).max(64).nullable().optional(),
});

/**
 * Maps a `webauthn_credentials` row.
 *
 * @param {Row} row - The row
 * @returns {WebAuthnCredential} The credential
 */
const toCredential = row => ({
  id: row.id,
  userLabel: row.user_label,
  publicKey: toBuffer(row.public_key),
  counter: Number(row.counter),
  transports: fromJson(row.transports, []),
  aaguid: row.aaguid ?? null,
  createdAt: Number(row.created_at),
  lastUsedAt: num(row.last_used_at),
});

/**
 * Lists the registered passkeys, oldest first.
 *
 * @param {ServiceDeps} deps - The store
 * @returns {Promise<WebAuthnCredential[]>} The credentials
 */
export const listCredentials = async ({ store }) => {
  const rows = await store.all(
    'SELECT * FROM webauthn_credentials ORDER BY created_at'
  );

  return rows.map(toCredential);
};

/**
 * A passkey by credential id, or null when it was never registered.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} id - The base64url credential id
 * @returns {Promise<WebAuthnCredential | null>} The credential, or null
 */
export const getCredential = async ({ store }, id) => {
  const row = await store.get(
    'SELECT * FROM webauthn_credentials WHERE id = ?',
    [id]
  );

  return row ? toCredential(row) : null;
};

/**
 * Stores a newly registered passkey.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {z.input<typeof credentialSchema>} input - The credential from the
 * registration ceremony
 * @returns {Promise<WebAuthnCredential>} The stored credential
 */
export const addCredential = async (deps, input) => {
  const data = parseInput(credentialSchema, input, 'credential');

  await deps.store.run(
    `INSERT INTO webauthn_credentials (id, user_label, public_key, counter, transports, aaguid, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      data.id,
      data.userLabel,
      Buffer.from(data.publicKey),
      data.counter,
      toJson(data.transports),
      data.aaguid ?? null,
      deps.clock.now(),
    ]
  );

  const created = await getCredential(deps, data.id);

  return /** @type {WebAuthnCredential} */ (created);
};

/**
 * Records a sign-in with a passkey: its new signature counter and the time.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {string} id - The credential id
 * @param {number} counter - The authenticator's signature counter
 * @returns {Promise<void>}
 */
export const touchCredential = async ({ store, clock }, id, counter) => {
  const result = await store.run(
    'UPDATE webauthn_credentials SET counter = ?, last_used_at = ? WHERE id = ?',
    [counter, clock.now(), id]
  );

  if (result.changes === 0) {
    throw notFound(`credential ${id} not found`);
  }
};

/**
 * Removes a passkey and ends its sessions.
 *
 * @param {ServiceDeps} deps - The store and transactor
 * @param {string} id - The credential id
 * @returns {Promise<void>}
 */
export const removeCredential = ({ store, tx }, id) =>
  tx.run(async () => {
    await store.run('DELETE FROM web_sessions WHERE credential_id = ?', [id]);

    const result = await store.run(
      'DELETE FROM webauthn_credentials WHERE id = ?',
      [id]
    );

    if (result.changes === 0) {
      throw notFound(`credential ${id} not found`);
    }
  });
