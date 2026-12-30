import { hash, timingSafeEqual } from 'node:crypto';

import { z } from 'zod';

import { conflict, notFound } from '#core/errors.mjs';
import { newShortCode, randomToken } from '#core/ids.mjs';
import { parseInput } from '#core/validation.mjs';
import { fromFlag, fromJson, num } from '#store/columns.mjs';

import {
  INVITE_CODE_BYTES,
  INVITE_TTL_MS,
  SETUP_CODE_GROUP,
  SETUP_CODE_TTL_MS,
} from './constants.mjs';
import { lockPeople } from './people-basics.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { Invite, ServiceDeps, SetupState } from './types.d.ts' */

const inviteSchema = z.strictObject({
  personId: z.string().min(1).max(64),
  label: z.string().trim().max(100).default(''),
  ttlMs: z.number().int().positive().optional(),
  by: z.string().max(64).nullable().default(null),
});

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
    await lockPeople(deps);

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
 * Marks setup complete, which retires the setup code for good. Only one call
 * closes it: the row stays locked until its transaction ends, and a second
 * call, waiting on that lock, finds it closed, on PostgreSQL's READ COMMITTED
 * too.
 *
 * @param {ServiceDeps} deps - The store
 * @returns {Promise<boolean>} Whether this call closed setup, false when it
 * was closed already
 */
export const completeSetup = async ({ store }) => {
  const result = await store.run(
    `INSERT INTO setup_state (id, completed, setup_code_hash, setup_code_expires_at) VALUES (1, 1, NULL, NULL)
     ON CONFLICT (id) DO UPDATE SET completed = 1, setup_code_hash = NULL, setup_code_expires_at = NULL
     WHERE setup_state.completed = 0`
  );

  return result.changes > 0;
};

const SELECT_INVITES =
  'SELECT i.*, p.name AS person_name FROM registration_invites i LEFT JOIN people p ON p.id = i.person_id';

/**
 * The prefix of an invite code's digest that identifies it in lists, the
 * audit log and `revokeInvite`.
 *
 * @param {string} codeHash - The code's SHA-256, in hex
 * @returns {string} The prefix
 */
const idHashOf = codeHash => codeHash.slice(0, 16);

/**
 * Maps a `registration_invites` row joined with its person's name.
 *
 * @param {Row} row - The row
 * @returns {Invite} The invite, identified by a digest prefix
 */
const toInvite = row => ({
  idHash: idHashOf(row.code_hash),
  label: row.label,
  expiresAt: Number(row.expires_at),
  person: row.person_id ? { id: row.person_id, name: row.person_name } : null,
});

/**
 * Issues an invite to register a passkey for a person.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {{ personId: string, label?: string, ttlMs?: number, by?: string | null }}
 * input - Whose passkey it adds, a name to suggest for it, how long the invite
 * stays valid, and who made it: a person, or `cli` on the server
 * @returns
 * {Promise<{ code: string, idHash: string, expiresAt: number, label: string }>}
 * The invite code, shown once, and the digest prefix that identifies it
 */
export const createInvite = async ({ store, clock }, input) => {
  const data = parseInput(inviteSchema, input, 'invite');
  const code = randomToken(INVITE_CODE_BYTES);
  const expiresAt = clock.now() + (data.ttlMs ?? INVITE_TTL_MS);
  const person = await store.get('SELECT id FROM people WHERE id = ?', [
    data.personId,
  ]);

  if (!person) {
    throw notFound(`person ${data.personId} not found`);
  }

  const codeHash = hash('sha256', code);

  await store.run(
    'INSERT INTO registration_invites (code_hash, label, person_id, expires_at, created_by) VALUES (?, ?, ?, ?, ?)',
    [codeHash, data.label, data.personId, expiresAt, data.by]
  );

  return { code, idHash: idHashOf(codeHash), expiresAt, label: data.label };
};

/**
 * An open invite by its code, or null when unknown or expired.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {string} code - The invite code
 * @returns {Promise<Row | undefined>} The row
 */
const openInvite = ({ store, clock }, code) =>
  store.get(`${SELECT_INVITES} WHERE i.code_hash = ? AND i.expires_at > ?`, [
    hash('sha256', code),
    clock.now(),
  ]);

/**
 * Checks an invite without using it up; `consumeInvite` once registration
 * succeeds.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {string} code - The invite code
 * @returns {Promise<Invite | null>} The invite, or null when unknown or
 * expired
 */
export const checkInvite = async (deps, code) => {
  const row = await openInvite(deps, code);

  return row ? toInvite(row) : null;
};

/**
 * Uses up an invite.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {string} code - The invite code
 * @returns {Promise<{ label: string, personId: string | null, by: string | null } | null>}
 * The invite's label and person and who made it, if an older version did not
 * leave that out, or null when unknown or expired
 */
export const consumeInvite = async ({ store, clock }, code) => {
  const row = await store.get(
    'DELETE FROM registration_invites WHERE code_hash = ? AND expires_at > ? RETURNING label, person_id, created_by',
    [hash('sha256', code), clock.now()]
  );

  return row
    ? {
        label: row.label,
        personId: row.person_id ?? null,
        by: row.created_by ?? null,
      }
    : null;
};

/**
 * Lists the open invites, soonest to expire first, or one person's.
 *
 * @param {ServiceDeps} deps - The store and clock
 * @param {{ personId?: string }} [filter] - Only this person's invites
 * @returns {Promise<Invite[]>} The invites, identified by a digest prefix
 */
export const listInvites = async ({ store, clock }, filter = {}) => {
  const person = filter.personId ? ' AND i.person_id = ?' : '';
  const rows = await store.all(
    `${SELECT_INVITES} WHERE i.expires_at > ?${person} ORDER BY i.expires_at`,
    filter.personId ? [clock.now(), filter.personId] : [clock.now()]
  );

  return rows.map(toInvite);
};

/**
 * Withdraws an open invite by the `idHash` that `listInvites` shows.
 *
 * @param {ServiceDeps} deps - The store and transactor
 * @param {string} idHash - The invite's digest prefix
 * @returns {Promise<Invite | null>} The removed invite, or null when there
 * was none
 */
export const revokeInvite = (deps, idHash) => {
  const prefix = parseInput(
    z.string().regex(/^[0-9a-f]{16}$/),
    idHash,
    'invite id'
  );

  return deps.tx.run(async () => {
    await lockPeople(deps);

    const row = await deps.store.get(
      `${SELECT_INVITES} WHERE i.code_hash LIKE ?`,
      [`${prefix}%`]
    );

    if (!row) {
      return null;
    }

    await deps.store.run(
      'DELETE FROM registration_invites WHERE code_hash = ?',
      [row.code_hash]
    );

    return toInvite(row);
  });
};

const step = z.enum([
  'providers',
  'accounts',
  'project',
  'messaging',
  'people',
  'done',
]);
export const wizardBody = z.strictObject({
  action: z.enum(['progress', 'finish', 'restart']),
  step: step.optional(),
  skipped: z.array(step).max(6).optional(),
});

/** @param {ServiceDeps} deps - Instance store
 * @returns {Promise<{ step: any, skipped: any, completedAt: number | null,
 * completedBy: any }>} Where the wizard stands. */
export const wizardState = async ({ store }) => {
  const row = await store.get(
    'SELECT wizard_step, wizard_skipped, wizard_completed_at, wizard_completed_by FROM setup_state WHERE id = 1'
  );
  return {
    step: row?.wizard_step ?? null,
    skipped: fromJson(row?.wizard_skipped, []) ?? [],
    completedAt: num(row?.wizard_completed_at),
    completedBy: row?.wizard_completed_by ?? null,
  };
};

/** Keep first-passkey registration closed even when the owner reopens the wizard.
 * @param {ServiceDeps} deps - Instance store and clock
 * @param {z.infer<typeof wizardBody>} input - Requested transition
 * @param {string} actor - Owner
 * @returns {ReturnType<typeof wizardState>} The state after the transition.
 */
export const updateWizard = async (deps, input, actor) => {
  const { action, step: current, skipped } = parseInput(wizardBody, input);
  const restart = action === 'restart';
  const finish = action === 'finish';
  const result = await deps.store.run(
    `UPDATE setup_state SET wizard_step = ?, wizard_skipped = ?, wizard_completed_at = ?, wizard_completed_by = ?
 WHERE id = 1 AND completed = 1 AND wizard_completed_at IS ${restart ? 'NOT ' : ''}NULL`,
    [
      action === 'progress' ? (current ?? 'providers') : null,
      JSON.stringify(action === 'progress' ? (skipped ?? []) : []),
      finish ? deps.clock.now() : null,
      finish ? actor : null,
    ]
  );
  if (!result.changes) {
    throw conflict('Setup state changed. Reload the dashboard.');
  }
  return wizardState(deps);
};
