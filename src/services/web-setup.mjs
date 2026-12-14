import { hash, timingSafeEqual } from 'node:crypto';

import { z } from 'zod';

import { newShortCode, randomToken } from '#core/ids.mjs';

import {
  INVITE_CODE_BYTES,
  INVITE_TTL_MS,
  SETUP_CODE_GROUP,
  SETUP_CODE_TTL_MS,
} from './constants.mjs';
import { fromFlag, num, parseInput } from './utils.mjs';

/** @import { ServiceDeps, SetupState } from './types.d.ts' */

/**
 * Compares two hex digests in constant time.
 *
 * @param {string} a - A hex digest
 * @param {string} b - Another hex digest
 * @returns {boolean} Whether they are equal
 */
const sameDigest = (a, b) =>
  a.length === b.length &&
  timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));

/**
 * Normalizes a typed setup code: case-insensitive, dash optional.
 *
 * @param {string} code - The code as typed
 * @returns {string} The code as issued, `XXXX-XXXX`
 */
const normalizeSetupCode = code => {
  const compact = code
    .trim()
    .toUpperCase()
    .replaceAll(/[^A-Z0-9]/g, '');

  if (compact.length !== 2 * SETUP_CODE_GROUP) {
    return compact;
  }

  return `${compact.slice(0, SETUP_CODE_GROUP)}-${compact.slice(SETUP_CODE_GROUP)}`;
};

/**
 * Whether the dashboard was set up, and whether a setup code is active.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @returns {Promise<SetupState>} The setup state
 */
export const setupState = async ({ store, clock }) => {
  const row = await store.get('SELECT * FROM setup_state WHERE id = 1');
  const expiresAt = num(row?.setup_code_expires_at);

  return {
    completed: fromFlag(row?.completed),
    codeActive:
      Boolean(row?.setup_code_hash) &&
      expiresAt !== null &&
      expiresAt > clock.now(),
    codeExpiresAt: expiresAt,
  };
};

/**
 * Issues a new one-time setup code, replacing any previous one.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {{ ttlMs?: number }} [options] - How long the code stays valid
 * @returns {Promise<{ code: string, expiresAt: number } | null>} The code,
 * or null once setup is complete
 */
export const createSetupCode = (deps, options = {}) =>
  deps.tx.run(async () => {
    const state = await setupState(deps);

    if (state.completed) {
      return null;
    }

    const code = `${newShortCode(SETUP_CODE_GROUP)}-${newShortCode(SETUP_CODE_GROUP)}`;
    const expiresAt = deps.clock.now() + (options.ttlMs ?? SETUP_CODE_TTL_MS);

    await deps.store.run(
      `INSERT INTO setup_state (id, completed, setup_code_hash, setup_code_expires_at) VALUES (1, 0, ?, ?)
       ON CONFLICT (id) DO UPDATE SET setup_code_hash = excluded.setup_code_hash,
         setup_code_expires_at = excluded.setup_code_expires_at`,
      [hash('sha256', code), expiresAt]
    );

    return { code, expiresAt };
  });

/**
 * Checks a typed setup code against the active one.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {string} code - The code, case-insensitive, dash optional
 * @returns {Promise<boolean>} Whether it is the active code
 */
export const verifySetupCode = async ({ store, clock }, code) => {
  const row = await store.get('SELECT * FROM setup_state WHERE id = 1');

  if (!row || fromFlag(row.completed) || !row.setup_code_hash) {
    return false;
  }

  if (Number(row.setup_code_expires_at) <= clock.now()) {
    return false;
  }

  return sameDigest(
    row.setup_code_hash,
    hash('sha256', normalizeSetupCode(code))
  );
};

/**
 * Marks setup complete, which retires the setup code for good.
 *
 * @param {ServiceDeps} deps - The store
 * @returns {Promise<void>}
 */
export const completeSetup = async ({ store }) => {
  await store.run(
    `INSERT INTO setup_state (id, completed, setup_code_hash, setup_code_expires_at) VALUES (1, 1, NULL, NULL)
     ON CONFLICT (id) DO UPDATE SET completed = 1, setup_code_hash = NULL, setup_code_expires_at = NULL`
  );
};

/**
 * Issues an invite to register another passkey.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {{ label: string, ttlMs?: number }} input - Whose passkey it is,
 * and how long the invite stays valid
 * @returns {Promise<{ code: string, expiresAt: number, label: string }>} The
 * invite code, shown once
 */
export const createInvite = async ({ store, clock }, input) => {
  const label = parseInput(
    z.string().trim().min(1).max(100),
    input.label,
    'invite label'
  );
  const code = randomToken(INVITE_CODE_BYTES);
  const expiresAt = clock.now() + (input.ttlMs ?? INVITE_TTL_MS);

  await store.run(
    'INSERT INTO registration_invites (code_hash, label, expires_at) VALUES (?, ?, ?)',
    [hash('sha256', code), label, expiresAt]
  );

  return { code, expiresAt, label };
};

/**
 * Checks an invite without using it up; `consumeInvite` once registration
 * succeeds.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {string} code - The invite code
 * @returns {Promise<{ label: string, expiresAt: number } | null>} The
 * invite, or null when unknown or expired
 */
export const checkInvite = async ({ store, clock }, code) => {
  const row = await store.get(
    'SELECT * FROM registration_invites WHERE code_hash = ?',
    [hash('sha256', code)]
  );

  if (!row || Number(row.expires_at) <= clock.now()) {
    return null;
  }

  return { label: row.label, expiresAt: Number(row.expires_at) };
};

/**
 * Uses up an invite.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {string} code - The invite code
 * @returns {Promise<{ label: string } | null>} The invite's label, or null
 * when unknown or expired
 */
export const consumeInvite = async ({ store, clock }, code) => {
  const row = await store.get(
    'DELETE FROM registration_invites WHERE code_hash = ? AND expires_at > ? RETURNING label',
    [hash('sha256', code), clock.now()]
  );

  return row ? { label: row.label } : null;
};

/**
 * Lists the open invites, soonest to expire first.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @returns {Promise<{ idHash: string, label: string, expiresAt: number }[]>}
 * The invites, identified by a digest prefix
 */
export const listInvites = async ({ store, clock }) => {
  const rows = await store.all(
    'SELECT * FROM registration_invites WHERE expires_at > ? ORDER BY expires_at',
    [clock.now()]
  );

  return rows.map(row => ({
    idHash: /** @type {string} */ (row.code_hash).slice(0, 16),
    label: row.label,
    expiresAt: Number(row.expires_at),
  }));
};

/**
 * Withdraws an open invite by the `idHash` that `listInvites` shows.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} idHash - The invite's digest prefix
 * @returns {Promise<boolean>} Whether an invite was removed
 */
export const revokeInvite = async ({ store }, idHash) => {
  const prefix = parseInput(
    z.string().regex(/^[0-9a-f]{16}$/),
    idHash,
    'invite id'
  );
  const result = await store.run(
    'DELETE FROM registration_invites WHERE code_hash LIKE ?',
    [`${prefix}%`]
  );

  return result.changes > 0;
};
