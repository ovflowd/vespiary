import { z } from 'zod';

import { conflict, notFound } from '#core/errors.mjs';
import { parseInput } from '#core/validation.mjs';
import { fromJson, num, toBuffer, toJson } from '#store/columns.mjs';

import { keepingOwnerAccess, lockPeople } from './people-checks.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { ServiceDeps, WebAuthnCredential } from './types.d.ts' */

const passkeyLabel = z.string().trim().min(1).max(100);
const personId = z.string().min(1).max(64);

export const credentialSchema = z.strictObject({
  id: z.string().min(1).max(1024),
  userLabel: passkeyLabel,
  personId,
  publicKey: z.instanceof(Uint8Array),
  counter: z.number().int().min(0).default(0),
  transports: z.array(z.string().min(1).max(32)).max(8).default([]),
  aaguid: z.string().min(1).max(64).nullable().optional(),
});

const credentialUpdateSchema = z
  .strictObject({
    userLabel: passkeyLabel.optional(),
    personId: personId.optional(),
  })
  .refine(
    patch => patch.userLabel !== undefined || patch.personId !== undefined,
    { message: 'give a new name or person' }
  );

const SELECT_CREDENTIALS =
  'SELECT c.*, p.name AS person_name FROM webauthn_credentials c LEFT JOIN people p ON p.id = c.person_id';

/**
 * Maps a `webauthn_credentials` row joined with its person's name.
 *
 * @param {Row} row - The row
 * @returns {WebAuthnCredential} The credential
 */
const toCredential = row => ({
  id: row.id,
  userLabel: row.user_label,
  personId: row.person_id ?? null,
  personName: row.person_name ?? null,
  publicKey: toBuffer(row.public_key),
  counter: Number(row.counter),
  transports: fromJson(row.transports, []),
  aaguid: row.aaguid ?? null,
  createdAt: Number(row.created_at),
  lastUsedAt: num(row.last_used_at),
});

/**
 * Lists the registered passkeys, oldest first, or one person's.
 *
 * @param {ServiceDeps} deps - The store
 * @param {{ personId?: string }} [filter] - Only this person's passkeys
 * @returns {Promise<WebAuthnCredential[]>} The credentials
 */
export const listCredentials = async ({ store }, filter = {}) => {
  const where = filter.personId ? ' WHERE c.person_id = ?' : '';
  const rows = await store.all(
    `${SELECT_CREDENTIALS}${where} ORDER BY c.created_at`,
    filter.personId ? [filter.personId] : []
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
  const row = await store.get(`${SELECT_CREDENTIALS} WHERE c.id = ?`, [id]);

  return row ? toCredential(row) : null;
};

/**
 * Throws unless a person exists.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} id - The person's id
 * @returns {Promise<void>}
 */
const assertPerson = async ({ store }, id) => {
  const row = await store.get('SELECT id FROM people WHERE id = ?', [id]);

  if (!row) {
    throw notFound(`person ${id} not found`);
  }
};

/**
 * Stores a newly registered passkey of a person.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {z.input<typeof credentialSchema>} input - The credential from the
 * registration ceremony and whose it is
 * @returns {Promise<WebAuthnCredential>} The stored credential
 */
export const addCredential = async (deps, input) => {
  const data = parseInput(credentialSchema, input, 'credential');

  await assertPerson(deps, data.personId);
  await deps.store.run(
    `INSERT INTO webauthn_credentials (id, user_label, person_id, public_key, counter, transports, aaguid, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      data.id,
      data.userLabel,
      data.personId,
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
 * Renames a passkey, or gives it to another person, whose roles then decide
 * what it may do. With `keepLast`, the last owner's passkey stays an owner's.
 *
 * @param {ServiceDeps} deps - The store and transactor
 * @param {string} id - The credential id
 * @param {z.input<typeof credentialUpdateSchema>} patch - The new name, the
 * new person, or both
 * @param {{ keepLast?: boolean }} [options] - Refuse to leave no owner with a
 * passkey
 * @returns
 * {Promise<{ before: WebAuthnCredential, after: WebAuthnCredential }>} The
 * credential as it was, for the audit log, and as it is now
 */
export const updateCredential = (deps, id, patch, options = {}) => {
  const data = parseInput(credentialUpdateSchema, patch, 'passkey update');

  return deps.tx.run(async () => {
    await lockPeople(deps);

    const current = await getCredential(deps, id);

    if (!current) {
      throw notFound(`passkey ${id} not found`);
    }

    if (data.personId !== undefined) {
      await assertPerson(deps, data.personId);
    }

    await keepingOwnerAccess(
      deps,
      options.keepLast ? `moving passkey ${current.userLabel}` : null,
      () =>
        deps.store.run(
          'UPDATE webauthn_credentials SET user_label = ?, person_id = ? WHERE id = ?',
          [
            data.userLabel ?? current.userLabel,
            data.personId ?? current.personId,
            id,
          ]
        )
    );

    const after = await getCredential(deps, id);

    return {
      before: current,
      after: /** @type {WebAuthnCredential} */ (after),
    };
  });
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
 * Throws when removing these passkeys would leave none. Call it inside the
 * transaction that removes them, after `lockPeople`, so two removals can't
 * both see one passkey left.
 *
 * @param {ServiceDeps} deps - The store
 * @param {number} removing - How many passkeys are about to go
 * @param {{ what: string, cli: string }} message - What is being removed,
 * and the command that may remove it anyway
 * @returns {Promise<void>}
 */
const assertPasskeysLeft = async ({ store }, removing, message) => {
  const row = await store.get('SELECT COUNT(*) AS n FROM webauthn_credentials');

  if (removing > 0 && Number(row?.n) <= removing) {
    throw conflict(
      `${message.what} would remove the last passkey, and nobody could sign in to the dashboard: invite someone or add a passkey first, or run \`${message.cli}\` on the server`
    );
  }
};

/**
 * Removes a person's passkeys, the sessions they started and the person's
 * open invites, inside the transaction that removes the person, after
 * `lockPeople`. With `keepLast`, refuses when they hold every passkey left.
 *
 * @param {ServiceDeps} deps - The store
 * @param {{ id: string, name: string }} person - The person
 * @param {{ keepLast?: boolean }} options - Refuse to remove the last ones
 * @returns {Promise<number>} How many passkeys went
 */
export const removeAccessOf = async (deps, person, options) => {
  const { store } = deps;
  const owned = await store.get(
    'SELECT COUNT(*) AS n FROM webauthn_credentials WHERE person_id = ?',
    [person.id]
  );
  const passkeys = Number(owned?.n ?? 0);

  if (options.keepLast) {
    await assertPasskeysLeft(deps, passkeys, {
      what: `removing ${person.name}`,
      cli: `vespiary people rm ${person.name}`,
    });
  }

  await store.run(
    'DELETE FROM web_sessions WHERE credential_id IN (SELECT id FROM webauthn_credentials WHERE person_id = ?)',
    [person.id]
  );
  await store.run('DELETE FROM webauthn_credentials WHERE person_id = ?', [
    person.id,
  ]);
  await store.run('DELETE FROM registration_invites WHERE person_id = ?', [
    person.id,
  ]);

  return passkeys;
};

/**
 * Removes a passkey and ends its sessions. With `keepLast`, the last passkey
 * stays, and so does the last one an owner holds: that would lock everybody
 * out of the dashboard, or out of managing it.
 *
 * @param {ServiceDeps} deps - The store and transactor
 * @param {string} id - The credential id
 * @param {{ keepLast?: boolean }} [options] - Refuse to remove the last one
 * @returns {Promise<WebAuthnCredential>} The removed credential
 */
export const removeCredential = async (deps, id, options = {}) => {
  const removed = await deps.tx.run(async () => {
    await lockPeople(deps);

    const credential = await getCredential(deps, id);

    if (!credential) {
      throw notFound(`credential ${id} not found`);
    }

    if (options.keepLast) {
      await assertPasskeysLeft(deps, 1, {
        what: `removing passkey ${credential.userLabel}`,
        cli: 'vespiary auth revoke <id>',
      });
    }

    await keepingOwnerAccess(
      deps,
      options.keepLast ? `removing passkey ${credential.userLabel}` : null,
      async () => {
        await deps.store.run(
          'DELETE FROM web_sessions WHERE credential_id = ?',
          [id]
        );
        await deps.store.run('DELETE FROM webauthn_credentials WHERE id = ?', [
          id,
        ]);
      }
    );

    return credential;
  });
  deps.events.revoke(`credential:${id}`);
  return removed;
};
